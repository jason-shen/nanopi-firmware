# NanoPi R2S firmware

OpenWrt for the NanoPi R2S with its own web interface, built with the official ImageBuilder. Needs Docker.

```sh
make build               # image ends up in out/<version>/
make disks               # find the SD card
make flash DISK=disk6    # erases the card, asks first
```

Put the card in the R2S, connect the WAN port to the modem and a computer to the LAN port, then open http://192.168.11.1/. The first visit asks for a password.

- `packages.txt` lists the packages added to the image.
- `files/` is copied over the root filesystem. The dashboard in `files/www/ui` is served directly at both `/` and `/ui/`.
- The router's first address is set in `files/etc/board.d/03_lan_address`.
- The standard OpenWrt interface stays at `/cgi-bin/luci/`.
- The Proxy page controls PassWall 2. It starts off on a fresh installation.
- The router sets its clock from a few time servers that skip PassWall 2, because some nodes refuse a wrong clock. They are in `files/etc/uci-defaults/91-time-servers`.
- PassWall 2 and its cores come from their own signed package feed. The feed address and key are in `files/etc/apk`, and the router uses the same ones for updates.

## Proxy

Add a node or import a subscription under **LuCI → Services → PassWall 2 → Node List** or **Node Subscribe**. Then open [Proxy](http://192.168.11.1/#proxy) on the router dashboard, choose a mode and node, and click **Apply changes**.

- **Global Proxy** uses the selected node for internet traffic.
- **Bypass China** connects directly to domains in `geosite:cn` and addresses in `geoip:cn`. Other destinations use the selected node.
- **Direct (Off)** turns off the main proxy and remembers the last node.

Changing modes or nodes restarts PassWall 2. The dashboard checks that the proxy process started and tries to restore the previous settings if it failed. The running indicator does not test the remote server. Device rules in LuCI still apply.

Bypass China manages its own `R2S` rule group (`r2s_cn` and `r2s_bypass`). Keep custom rules in a separate group. The dashboard uses `files/usr/libexec/rpcd/r2s.proxy` to list node labels and apply settings without sending proxy credentials to the browser.

### Subscription certificate pins

For a Trojan subscription whose TLS hostname differs from its certificate, the dashboard firmware supports a public key pin with sing-box. The pin applies to every Trojan node imported from that subscription. Only use this for a group whose servers share one verified public key.

The optional `r2s_spki` field belongs to the `subscribe_list` section in `/etc/config/passwall2`. It holds the base64-encoded SHA-256 digest of the server's DER SubjectPublicKeyInfo. The firmware doesn't embed any account or provider settings. Keep the PassWall 2 configuration when upgrading or restore the subscription and its pin from your backup on a new card.

Node refreshes preserve the pin. If the provider rotates keys, connections will fail until you verify the replacement key independently and update the pin. A PassWall 2 package upgrade can overwrite the sing-box integration. Reapply `files/etc/uci-defaults/93-passwall2-spki` after checking that the updated package still needs it.

## Recovering the PassWall 2 page

PassWall 2 26.12.1 can show `attempt to concatenate field 'port' (a nil value)` if a SOCKS entry has no listen port. The image patches LuCI on first boot and after sysupgrade so you can open the page and edit or remove the incomplete entry. It leaves your settings intact.

On an older image, or if a package update brings the error back, run this from the project directory and reload LuCI.

```sh
ssh root@192.168.11.1 'sh -s && rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/*' < files/etc/uci-defaults/92-passwall2-socks
```

## Flashing a downloaded image

Pick the `.img.gz` from the release in balenaEtcher and write it to the card. There is no need to unpack it.

On a Mac, Etcher sometimes stops with "Error spawning the child process" and suggests the archive is corrupted. This is a startup bug in Etcher, seen in 2.1.2 and 2.1.12, and the image is fine. Retry keeps failing, so quit Etcher, open it again and enter the password when asked. It can take a few tries.

You can also write the card from the Mac's terminal. Find it with `diskutil list external physical` and put its number in place of `N`. This erases the card:

```sh
diskutil unmountDisk /dev/diskN
gzip -dc ~/Downloads/openwrt-*-sysupgrade.img.gz | sudo dd of=/dev/rdiskN ibs=64k obs=4m
diskutil eject /dev/diskN
```

`gzip` warns about trailing garbage. That is update information for the router and can be ignored.

## Remote access

Tailscale is installed but not signed in. Open the Remote page on the router and sign in there. Then, in the Tailscale admin console, approve the shared network and turn off key expiry for the router. Without the second step it drops off the network when its key runs out.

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
