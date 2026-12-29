VERSION ?= 25.12.7
PROFILE ?= friendlyarm_nanopi-r2s
# Size of the root partition in MB. Packages and settings share it.
ROOTFS  ?= 1024
FS      ?= squashfs

# The haproxy package starts a sample config that listens on every interface.
# PassWall 2 runs its own copy when load balancing is on.
DISABLED := haproxy

BUILDER  := openwrt/imagebuilder:rockchip-armv8-$(VERSION)
PACKAGES := $(shell sed 's/\#.*//' packages.txt)
OUT      := out/$(VERSION)
IMG      := $(OUT)/openwrt-$(VERSION)-rockchip-armv8-$(PROFILE)-$(FS)-sysupgrade.img

.PHONY: build disks flash clean

build:
	mkdir -p $(OUT) .cache/$(VERSION)
	# The builder runs as uid 1000, which may not be you on Linux.
	chmod a+rwx $(OUT) .cache/$(VERSION)
	docker run --rm --platform linux/amd64 \
		-v "$(CURDIR)/$(OUT):/out" -v "$(CURDIR)/.cache/$(VERSION):/builder/dl" \
		-v "$(CURDIR)/files:/overlay:ro" $(BUILDER) \
		sh -c 'cp /overlay/etc/apk/keys/* keys/ && \
			cat /overlay/etc/apk/repositories.d/customfeeds.list >> repositories && \
			make image PROFILE=$(PROFILE) PACKAGES="$(PACKAGES)" \
				ROOTFS_PARTSIZE=$(ROOTFS) BIN_DIR=/out FILES=/overlay \
				DISABLED_SERVICES="$(DISABLED)"'
	# The .gz has sysupgrade metadata appended, so gzip warns about trailing
	# garbage and exits non-zero on a good file.
	gzip -dc $(IMG).gz > $(IMG) 2>/dev/null || true
	test -s $(IMG)
	@ls -lh $(IMG)

disks:
	diskutil list external physical

flash:
	@./flash.sh "$(IMG)" "$(DISK)"

clean:
	rm -rf out .cache
