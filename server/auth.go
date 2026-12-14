package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"log"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"
)

type attempt struct {
	count int
	start time.Time
}

type user struct {
	ID       string `json:"id"`
	Username string `json:"username"`
	Admin    bool   `json:"admin"`
	Quota    int64  `json:"quota"`
	Used     int64  `json:"used"`
	Disabled bool   `json:"disabled"`
}

func randomID() string {
	b := make([]byte, 16)
	_, e := rand.Read(b)
	if e != nil {
		panic(e)
	}
	return hex.EncodeToString(b)
}

func randomToken() string {
	b := make([]byte, 32)
	_, e := rand.Read(b)
	if e != nil {
		panic(e)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func hashToken(s string) string { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }
func passwordHash(s string) string {
	salt := make([]byte, 16)
	rand.Read(salt)
	h := argon2.IDKey([]byte(s), salt, 2, 32*1024, 2, 32)
	return hex.EncodeToString(salt) + ":" + hex.EncodeToString(h)
}

func passwordOK(s, h string) bool {
	parts := strings.Split(h, ":")
	if len(parts) != 2 {
		return false
	}
	salt, e := hex.DecodeString(parts[0])
	if e != nil {
		return false
	}
	want, e := hex.DecodeString(parts[1])
	if e != nil {
		return false
	}
	got := argon2.IDKey([]byte(s), salt, 2, 32*1024, 2, 32)
	return subtle.ConstantTimeCompare(got, want) == 1
}

func (a *app) bootstrap(username, password string) error {
	var n int
	if e := a.db.QueryRow("SELECT count(*) FROM users").Scan(&n); e != nil {
		return e
	}
	if n > 0 {
		return nil
	}
	if strings.TrimSpace(username) == "" && password == "" {
		log.Printf("首次启动：尚未创建管理员账号，请打开网页「设置 → 账号与同步」完成初始化（或通过 YONOTE_ADMIN / YONOTE_PASSWORD 环境变量静默创建）")
		return nil
	}
	if len(password) < 12 || strings.TrimSpace(username) == "" {
		return errors.New("first start: set YONOTE_ADMIN and YONOTE_PASSWORD (at least 12 characters)")
	}
	_, e := a.db.Exec("INSERT INTO users(id,username,pass,admin) VALUES(?,?,?,1)", randomID(), strings.TrimSpace(username), passwordHash(password))
	return e
}

// Activity timestamps have minute precision. Authentication still reads the live credential on every request.
func activityDue(last string) bool {
	at, err := time.Parse(time.RFC3339Nano, last)
	return err != nil || time.Since(at) >= time.Minute
}

func (a *app) loadUsage(u *user) error {
	return a.db.QueryRow("SELECT COALESCE(sum(size),0) FROM blobs WHERE user_id=?", u.ID).Scan(&u.Used)
}

func (a *app) me(w http.ResponseWriter, r *http.Request, u user) error {
	if err := a.loadUsage(&u); err != nil {
		return err
	}
	output(w, 200, u)
	return nil
}

func (a *app) auth(admin bool, h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		var u user
		digest := hashToken(token)
		var lastSeen string
		e := a.db.QueryRow(`SELECT u.id,u.username,u.admin,u.quota,u.disabled,d.last_seen FROM users u JOIN devices d ON d.user_id=u.id WHERE d.token=?`, digest).Scan(&u.ID, &u.Username, &u.Admin, &u.Quota, &u.Disabled, &lastSeen)
		if e != nil || u.Disabled {
			fail(w, apiError{401, "登录已失效，请重新连接账号"})
			return
		}
		if admin && !u.Admin {
			fail(w, apiError{403, "需要管理员权限"})
			return
		}
		if activityDue(lastSeen) {
			_, _ = a.db.Exec("UPDATE devices SET last_seen=? WHERE token=? AND last_seen=?", now(), digest, lastSeen)
		}
		if e = h(w, r, u); e != nil {
			fail(w, e)
		}
	}
}

func (a *app) setupStatus(w http.ResponseWriter, r *http.Request) {
	var n int
	if e := a.db.QueryRow("SELECT count(*) FROM users").Scan(&n); e != nil {
		fail(w, e)
		return
	}
	output(w, 200, map[string]bool{"needsSetup": n == 0})
}

func (a *app) setup(w http.ResponseWriter, r *http.Request) {
	var in struct{ Username, Password, Device string }
	if e := decodeLimit(w, r, &in, 4<<10); e != nil {
		fail(w, e)
		return
	}
	username := strings.TrimSpace(in.Username)
	if len(username) < 2 || len(username) > 64 {
		fail(w, bad("用户名长度需在 2 到 64 个字符之间"))
		return
	}
	if len(in.Password) < 12 || len(in.Password) > 256 {
		fail(w, bad("管理员密码至少需要 12 位字符"))
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	var n int
	if e := a.db.QueryRow("SELECT count(*) FROM users").Scan(&n); e != nil {
		fail(w, e)
		return
	}
	if n > 0 {
		fail(w, apiError{403, "系统已完成初始化，请直接登录"})
		return
	}
	uid := randomID()
	if _, e := a.db.Exec("INSERT INTO users(id,username,pass,admin) VALUES(?,?,?,1)", uid, username, passwordHash(in.Password)); e != nil {
		fail(w, e)
		return
	}
	token := randomToken()
	device := strings.TrimSpace(in.Device)
	if len(device) > 100 {
		device = device[:100]
	}
	if device == "" {
		device = "管理员设备"
	}
	if _, e := a.db.Exec("INSERT INTO devices(id,user_id,name,token,last_seen) VALUES(?,?,?,?,?)", randomID(), uid, device, hashToken(token), now()); e != nil {
		fail(w, e)
		return
	}
	u := user{ID: uid, Username: username, Admin: true, Quota: 2147483648, Used: 0}
	output(w, 200, map[string]any{"token": token, "user": u})
}

func (a *app) setTrustedProxies(spec string) error {
	var list []netip.Prefix
	for _, part := range strings.Split(spec, ",") {
		item := strings.TrimSpace(part)
		if item == "" {
			continue
		}
		if strings.Contains(item, "/") {
			p, err := netip.ParsePrefix(item)
			if err != nil {
				return errors.New("invalid YONOTE_TRUSTED_PROXIES entry: " + item)
			}
			if p.Addr().Is4In6() {
				bits := p.Bits() - 96
				if bits < 0 {
					bits = 0
				}
				p = netip.PrefixFrom(p.Addr().Unmap(), bits)
			}
			list = append(list, p.Masked())
		} else {
			addr, err := netip.ParseAddr(item)
			if err != nil {
				return errors.New("invalid YONOTE_TRUSTED_PROXIES entry: " + item)
			}
			addr = addr.Unmap()
			list = append(list, netip.PrefixFrom(addr, addr.BitLen()))
		}
	}
	a.trustedProxies = list
	return nil
}

func (a *app) isTrustedProxy(addr netip.Addr) bool {
	if !addr.IsValid() || len(a.trustedProxies) == 0 {
		return false
	}
	addr = addr.Unmap()
	for _, p := range a.trustedProxies {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

func parseRemoteIP(remoteAddr string) (netip.Addr, string) {
	host := strings.TrimSpace(remoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	} else {
		host = strings.TrimPrefix(host, "[")
		host = strings.TrimSuffix(host, "]")
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		return addr, addr.String()
	}
	return netip.Addr{}, host
}

// clientIP returns the direct peer IP unless the immediate peer is in trustedProxies,
// in which case proxy-supplied headers (X-Real-IP, then right-to-left X-Forwarded-For) are honored.
func (a *app) clientIP(r *http.Request) string {
	peerAddr, peerStr := parseRemoteIP(r.RemoteAddr)
	if !peerAddr.IsValid() || !a.isTrustedProxy(peerAddr) {
		return peerStr
	}
	if raw := strings.TrimSpace(r.Header.Get("X-Real-IP")); raw != "" {
		if addr, err := netip.ParseAddr(raw); err == nil {
			return addr.Unmap().String()
		}
	}
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		var chain []netip.Addr
		for _, part := range parts {
			if addr, err := netip.ParseAddr(strings.TrimSpace(part)); err == nil {
				chain = append(chain, addr.Unmap())
			}
		}
		if len(chain) > 0 {
			for i := len(chain) - 1; i >= 0; i-- {
				if !a.isTrustedProxy(chain[i]) {
					return chain[i].String()
				}
			}
			return chain[0].String()
		}
	}
	return peerStr
}

func (a *app) login(w http.ResponseWriter, r *http.Request) {
	var in struct{ Username, Password, Device string }
	if e := decodeLimit(w, r, &in, 4<<10); e != nil {
		fail(w, e)
		return
	}
	if len(in.Username) > 64 || len(in.Password) > 256 {
		fail(w, apiError{401, "账号或密码错误"})
		return
	}
	host := a.clientIP(r)
	a.loginMu.Lock()
	at := a.attempts[host]
	if time.Since(at.start) > time.Minute {
		at = attempt{start: time.Now()}
	}
	at.count++
	a.attempts[host] = at
	if len(a.attempts) > 4096 {
		for k, v := range a.attempts {
			if time.Since(v.start) > time.Minute {
				delete(a.attempts, k)
			}
		}
	}
	a.loginMu.Unlock()
	if at.count > 12 {
		w.Header().Set("Retry-After", "60")
		fail(w, apiError{429, "尝试次数较多，请一分钟后重试"})
		return
	}
	var u user
	var pass string
	e := a.db.QueryRow("SELECT id,username,pass,admin,quota,disabled FROM users WHERE username=?", strings.TrimSpace(in.Username)).Scan(&u.ID, &u.Username, &pass, &u.Admin, &u.Quota, &u.Disabled)
	if e != nil || u.Disabled {
		fail(w, apiError{401, "账号或密码错误"})
		return
	}
	if a.loginSem != nil {
		select {
		case a.loginSem <- struct{}{}:
			defer func() { <-a.loginSem }()
		default:
			w.Header().Set("Retry-After", "5")
			fail(w, apiError{503, "登录校验繁忙，请稍后重试"})
			return
		}
	}
	if !passwordOK(in.Password, pass) {
		fail(w, apiError{401, "账号或密码错误"})
		return
	}
	if e = a.loadUsage(&u); e != nil {
		fail(w, e)
		return
	}
	token := randomToken()
	if len(in.Device) > 100 {
		in.Device = in.Device[:100]
	}
	if in.Device == "" {
		in.Device = "新设备"
	}
	_, e = a.db.Exec("INSERT INTO devices(id,user_id,name,token,last_seen) VALUES(?,?,?,?,?)", randomID(), u.ID, in.Device, hashToken(token), now())
	if e != nil {
		fail(w, e)
		return
	}
	output(w, 200, map[string]any{"token": token, "user": u})
}
