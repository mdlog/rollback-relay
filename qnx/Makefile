# Rollback Relay - native C sources for the QNX 8.0 target.
#
#   make host        build relay + slotsel + the unit tests with the host compiler
#   make host-test   ... and run the unit tests against the TypeScript
#                    implementation's vectors (needs OpenSSL's libcrypto)
#   make qnx         cross-compile the target binaries with qcc
#                    (source qnxsdp-env.sh from QNX SDP 8.0 first)

CORE_SRC := src/sha256.c src/slotcfg.c src/manifest.c src/updater.c
CORE_HDR := src/sha256.h src/slotcfg.h src/manifest.h src/updater.h

HOST_CC ?= cc
HOST_CFLAGS := -std=c11 -D_POSIX_C_SOURCE=200809L -D_DEFAULT_SOURCE -Wall -Wextra -Werror -O2 -Isrc
HOST_LIBS := -lcrypto -lm
HOST := build/host

QCC ?= qcc
QNX_ARCH ?= gcc_ntox86_64
QNX_CFLAGS := -V$(QNX_ARCH) -std=gnu11 -Wall -Wextra -O2 -Isrc
QNX_LIBS := -lcrypto -lm
QNX := build/qnx

.PHONY: host host-test qnx clean

host: $(HOST)/host_test $(HOST)/relay $(HOST)/slotsel

$(HOST)/host_test: test/host_test.c $(CORE_SRC) $(CORE_HDR)
	@mkdir -p $(HOST)
	$(HOST_CC) $(HOST_CFLAGS) -o $@ test/host_test.c $(CORE_SRC) $(HOST_LIBS)

$(HOST)/relay: src/relay_cli.c $(CORE_SRC) $(CORE_HDR)
	@mkdir -p $(HOST)
	$(HOST_CC) $(HOST_CFLAGS) -o $@ src/relay_cli.c $(CORE_SRC) $(HOST_LIBS)

$(HOST)/slotsel: src/slotsel.c src/slotcfg.c src/sha256.c src/slotcfg.h src/sha256.h
	@mkdir -p $(HOST)
	$(HOST_CC) $(HOST_CFLAGS) -o $@ src/slotsel.c src/slotcfg.c src/sha256.c

host-test: host
	./$(HOST)/host_test ..

# --- QNX 8.0 target (qcc from QNX SDP 8.0) ---------------------------------

QNX_BINS := $(QNX)/relayd $(QNX)/relay $(QNX)/slotsel $(QNX)/fwapp-v1 $(QNX)/fwapp-v2 $(QNX)/fwapp-v2-bad

qnx: $(QNX_BINS)

$(QNX)/relayd: src/relayd_qnx.c $(CORE_SRC) $(CORE_HDR)
	@mkdir -p $(QNX)
	$(QCC) $(QNX_CFLAGS) -o $@ src/relayd_qnx.c $(CORE_SRC) $(QNX_LIBS)

$(QNX)/relay: src/relay_cli.c $(CORE_SRC) $(CORE_HDR)
	@mkdir -p $(QNX)
	$(QCC) $(QNX_CFLAGS) -o $@ src/relay_cli.c $(CORE_SRC) $(QNX_LIBS)

$(QNX)/slotsel: src/slotsel.c src/slotcfg.c src/sha256.c src/slotcfg.h src/sha256.h
	@mkdir -p $(QNX)
	$(QCC) $(QNX_CFLAGS) -o $@ src/slotsel.c src/slotcfg.c src/sha256.c

$(QNX)/fwapp-v1: src/fwapp.c
	@mkdir -p $(QNX)
	$(QCC) $(QNX_CFLAGS) -DFW_VERSION='"1.0.0"' -o $@ src/fwapp.c -lham

$(QNX)/fwapp-v2: src/fwapp.c
	@mkdir -p $(QNX)
	$(QCC) $(QNX_CFLAGS) -DFW_VERSION='"2.0.0"' -o $@ src/fwapp.c -lham

# The defective candidate: healthy for 5 beats, then the heartbeat stops.
$(QNX)/fwapp-v2-bad: src/fwapp.c
	@mkdir -p $(QNX)
	$(QCC) $(QNX_CFLAGS) -DFW_VERSION='"2.0.0-bad"' -DFW_HEALTHY_BEATS=5 -o $@ src/fwapp.c -lham

clean:
	rm -rf build
