package authsystem

import (
	"os"
	"testing"
)

func TestFlow(t *testing.T) {
	app, card := os.Getenv("APP"), os.Getenv("CARD")
	client := NewAuthSystemClient(os.Getenv("BASE"))
	notice, err := client.Announcement(app)
	if err != nil || notice["announcement"] != os.Getenv("NOTICE") {
		t.Fatal("text", err)
	}
	login, err := client.Login(app, card, "sdk-go", "")
	token, ok := login["token"].(string)
	if err != nil || !ok || token == "" {
		t.Fatal("login", err)
	}
	heartbeat, err := client.Heartbeat(app, card, token)
	if err != nil || heartbeat["result"] != "1" {
		t.Fatal("heartbeat", err)
	}
	expiry, err := client.Expiry(app, card, token)
	if err != nil || expiry["expires_at"] == nil {
		t.Fatal("expiry", err)
	}
	logout, err := client.Logout(app, card, token)
	if err != nil || logout["result"] != "1" {
		t.Fatal("logout", err)
	}
}
