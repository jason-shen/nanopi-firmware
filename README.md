# NanoPi R2S firmware

OpenWrt for the NanoPi R2S with its own web interface, built with the official ImageBuilder. Needs Docker.

```sh
make build               # image ends up in out/<version>/
make disks               # find the SD card
make flash DISK=disk6    # erases the card, asks first
```

Put the card in the R2S, connect the WAN port to the modem and a computer to the LAN port, then open http://192.168.1.1/. The first visit asks for a password.

- `packages.txt` lists the packages added to the image.
- `files/` is copied over the root filesystem. The web interface is in `files/www/ui`.
- The standard OpenWrt interface stays at `/cgi-bin/luci/`.
- PassWall 2 is under Services in the standard interface. It is off until you add a node.
- PassWall 2 and its cores come from their own signed package feed. The feed address and key are in `files/etc/apk`, and the router uses the same ones for updates.

## Remote access

Tailscale is installed but not signed in. Once the router is online:

```sh
ssh root@192.168.1.1
tailscale up --advertise-routes=192.168.1.0/24 --accept-dns=false
```

Open the link it prints and sign in. Then, in the Tailscale admin console, approve the route and turn off key expiry for the router. Without the second step it drops off the network when its key runs out.

## Publishing

Pushing a tag that starts with `v` builds the image on GitHub and attaches it to a release:

```sh
git tag v1.0.0
git push origin v1.0.0
```

The attached `.img.gz` works for flashing a card and for updating a running router.

## Other OpenWrt versions

Build another release with `make build VERSION=25.12.7`.

For a release series other than 25.12, change the version in `files/etc/apk/repositories.d/customfeeds.list` too.
