from os import environ as env
from authsystem_client import AuthSystemClient
from auth_client import AuthClient

base, app, card = env["BASE"], env["APP"], env["CARD"]
c = AuthSystemClient(base)
assert c.Announcement(app) == env["NOTICE"]
assert c.Version(app)["version"] == "1.0.0"
token = c.Login(app, card, "sdk-py")["token"]
assert c.Heartbeat(app, card, token)["result"] == "1"
assert c.Expiry(app, card, token)["expires_at"]
assert c.Logout(app, card, token)["result"] == "1"
assert c.Heartbeat(app, card, token)["errcode"] == "-1002"

c = AuthClient(base,app)
assert c.announcement() == env["NOTICE"]
card = env["OTHER_CARD"]
assert c.login(card,"sdk-stdlib").ok
c.heartbeat(card)
assert c.expiry(card)
c.logout(card)
assert c.token is None
