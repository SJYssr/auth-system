import authsystem.AuthClient;
public class Probe {
    public static void main(String[] args) throws Exception {
        AuthClient client = new AuthClient(System.getenv("BASE"), System.getenv("APP"));
        String card = System.getenv("CARD");
        if (!client.announcement().equals(System.getenv("NOTICE"))) throw new AssertionError("announcement");
        if (!client.latestVersion().equals("1.0.0")) throw new AssertionError("version");
        if (!client.login(card, "sdk-java", "").ok()) throw new AssertionError("login");
        client.heartbeatWithRetry(card);
        if (client.expiry(card).isEmpty()) throw new AssertionError("expiry");
        client.logout(card);
        try {
            client.heartbeat(card);
            throw new AssertionError("logout");
        } catch (AuthClient.AuthException e) {
            if (!"-1002".equals(e.errcode)) throw e;
        }
    }
}
