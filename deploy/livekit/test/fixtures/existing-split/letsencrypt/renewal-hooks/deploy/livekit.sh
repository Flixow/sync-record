#!/bin/sh
set -e
D=/etc/letsencrypt/live/rtc.syncgrowth.pl
install -m 0640 -o root -g livekit "$D/fullchain.pem" /etc/livekit/tls/fullchain.pem
install -m 0640 -o root -g livekit "$D/privkey.pem" /etc/livekit/tls/privkey.pem
systemctl reload nginx
systemctl restart livekit
