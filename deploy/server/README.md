# Running the Torque services on a server

One machine (Ubuntu 24.04 with Docker) runs the pricer, the settler and Caddy,
which gives the pricer an HTTPS address at `https://<ip-with-dashes>.sslip.io`.
The keeper and the Phoenix demo fork join later.

Nothing secret is in git. The server holds what you copy by hand:
`~/torque/.env` and, in `~/torque-keys/`, `quote-signer.json`, `oracle-signer.json`
and `faucet.json`.

Below, `IP` is the server's address and `KEY` its SSH key, e.g.
`IP=13.49.252.193` and `KEY=~/.ssh/torque.pem`.

## 1. Copy the code (from your Mac, in the repo folder)

```bash
git fetch dev main
git archive dev/main | ssh -i $KEY ubuntu@$IP "mkdir -p ~/torque && tar -x -C ~/torque"
```

`git archive` sends only committed files: no `.env`, keys or `node_modules`.

## 2. Copy the signing keys

Once, on your Mac, give the faucet its own key (it becomes the test USDC's mint
authority and gets 3 SOL from the deployer for the 0.02 SOL each request hands out):

```bash
node scripts/faucet-setup.mjs
```

Then copy the three keys:

```bash
ssh -i $KEY ubuntu@$IP "mkdir -p ~/torque-keys && chmod 700 ~/torque-keys"
scp -i $KEY ~/.config/torque-keys/quote-signer.json ~/.config/torque-keys/oracle-signer.json ~/.config/torque-keys/faucet.json ubuntu@$IP:torque-keys/
ssh -i $KEY ubuntu@$IP "chmod 600 ~/torque-keys/*.json"
```

Only these three. The deployer (admin) key stays on your Mac.

## 3. Write the server's .env (on the server)

```bash
nano ~/torque/.env
```

```
COINGECKO_API_KEY=<your key>
DOMAIN=13-49-252-193.sslip.io
```

Save with Ctrl+O, Enter, Ctrl+X, then `chmod 600 ~/torque/.env`.

## 4. Start

```bash
cd ~/torque && docker compose -f deploy/server/compose.yml up -d --build
docker compose -f deploy/server/compose.yml logs -f --tail 50
```

The pricer logs `Pricer on :8787 for vault GA5M6…`. Caddy fetches the HTTPS
certificate on the first request. Check from your Mac:

```bash
curl https://13-49-252-193.sslip.io/status
```

Ports 80 and 443 must be open in the instance's security group (the HTTP and
HTTPS boxes at launch).

Stop the pricer and settler on your Mac once the server runs them, so only one
settler signs.

## 5. The Phoenix demo fork

A Surfpool copy of Solana mainnet runs on this server, so the vault's hedges
trade on Phoenix's real program and against Phoenix's real order books,
without real money. It is labelled everywhere as a demo fork, not the real
Phoenix.

Add the mainnet RPC to `~/torque/.env` (the same Helius key works for mainnet):

```
SOLANA_MAINNET_RPC_URL=https://mainnet.helius-rpc.com/?api-key=<your Helius key>
```

Install and start the fork as a service (it restarts itself every day for a
fresh copy of mainnet):

```bash
mkdir -p ~/surfpool && sudo cp ~/torque/deploy/server/surfpool.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now surfpool
```

Check it answers (it listens only on Docker's internal address):

```bash
curl -s http://172.17.0.1:8899 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getSlot"}'
```

Then `docker compose -f deploy/server/compose.yml up -d --build` starts the
`fork` service with the rest. Each minute it copies Phoenix's prices and books
from mainnet onto the fork, reads the devnet vault's options and trades the
fork's perps to offset their delta. Its first run sets up our trader on the
fork. See it at `https://<DOMAIN>/fork`.

| What | Command |
|---|---|
| Fork logs | `journalctl -u surfpool -f` |
| Fork keeper logs | `docker compose -f deploy/server/compose.yml logs -f fork` |
| Fresh copy of mainnet now | `sudo systemctl restart surfpool` |

## Updating

Repeat step 1, then `docker compose -f deploy/server/compose.yml up -d --build`.

## Everyday commands (in ~/torque)

| What | Command |
|---|---|
| Status | `docker compose -f deploy/server/compose.yml ps` |
| Logs | `docker compose -f deploy/server/compose.yml logs -f settler` |
| Restart one | `docker compose -f deploy/server/compose.yml restart pricer` |
| Stop all | `docker compose -f deploy/server/compose.yml down` |
