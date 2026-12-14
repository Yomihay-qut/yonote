package main

import (
	"context"
	"database/sql"
	"flag"
	"fmt"
	"log"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

type app struct {
	db               *sql.DB
	dir, web, origin string
	trustedProxies   []netip.Prefix
	mu               sync.Mutex
	loginMu          sync.Mutex
	attempts         map[string]attempt
	loginSem         chan struct{}
	agentMu          sync.Mutex
	agentHits        map[string]attempt
}

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func main() {
	addr := flag.String("addr", "127.0.0.1:8787", "listen address")
	dir := flag.String("data", "./data", "data directory")
	web := flag.String("web", "", "optional external web assets directory (defaults to embedded UI)")
	backup := flag.String("backup", "", "write consistent SQLite snapshot and exit")
	version := flag.Bool("version", false, "print the application version and exit")
	flag.Parse()
	if *version {
		fmt.Println(appVersion)
		return
	}
	a, e := openApp(*dir, *web, os.Getenv("YONOTE_ORIGIN"))
	if e != nil {
		log.Fatal(e)
	}
	defer a.db.Close()
	if e = a.setTrustedProxies(os.Getenv("YONOTE_TRUSTED_PROXIES")); e != nil {
		log.Fatal(e)
	}
	if *backup != "" {
		target, e := filepath.Abs(*backup)
		if e != nil {
			log.Fatal(e)
		}
		if _, e = os.Stat(target); !os.IsNotExist(e) {
			log.Fatal("backup target must be a new file")
		}
		if _, e = a.db.Exec("VACUUM INTO ?", target); e != nil {
			log.Fatal(e)
		}
		return
	}
	if e = a.bootstrap(os.Getenv("YONOTE_ADMIN"), os.Getenv("YONOTE_PASSWORD")); e != nil {
		log.Fatal(e)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		t := time.NewTicker(time.Hour)
		defer t.Stop()
		a.cleanup()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				a.cleanup()
			}
		}
	}()
	server := &http.Server{Addr: *addr, Handler: a.routes(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 90 * time.Second, WriteTimeout: 90 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 1 << 20}
	go func() {
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		server.Shutdown(c)
	}()
	log.Printf("便签 listening on %s", *addr)
	if e = server.ListenAndServe(); e != nil && e != http.ErrServerClosed {
		log.Fatal(e)
	}
}
