# External observer peers

Node 0.4.21 adds one public QUIC endpoint for `acrux node propose`. Set
`ACRUX_PEER_PORT=4940` and `ACRUX_PEER_ADDRESS=rpc.acrux.computer:4940` in the
host environment. Compose publishes that UDP port on `net`; the twelve simulated
validator links, the metrics port and the API stay on the container network.
If the chosen port changes, update its advertised address and firewall rule too.

On an existing host, allow `4940/udp` through its provider firewall and run
`ufw allow 4940/udp`. The install script allows this port for new hosts (or
`ACRUX_PEER_PORT` when supplied to the installer). Caddy does not proxy the QUIC
connection; the gateway supplies the public address and the QUIC certificate.
No deploy or firewall command is performed by the local check.
