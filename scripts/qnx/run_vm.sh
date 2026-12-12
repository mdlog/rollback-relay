#!/usr/bin/env bash
# run_vm.sh - boot, drive and stop the QNX 8.0 VM built by build_vm.sh.
#
#   scripts/qnx/run_vm.sh start      boot headless; the serial console goes to
#                                    qnx/build/vm/console.log
#   scripts/qnx/run_vm.sh wait <re>  wait until the console log matches <re>
#   scripts/qnx/run_vm.sh ssh <cmd>  run a command on the QNX target as root
#   scripts/qnx/run_vm.sh put <src> <dst>   copy a host file onto the target
#   scripts/qnx/run_vm.sh stop       power the VM off
#
# mkqnximage's own runner bridges the guest onto the host LAN, which needs a
# root-configured bridge. This runner uses QEMU user-mode networking instead:
# the guest gets 10.0.2.15 by DHCP and its sshd is forwarded to
# 127.0.0.1:$RELAY_VM_SSH_PORT (default 2240). Same image, no root needed.
# A reboot inside the guest (shutdown -S reboot) resets the VM and reloads
# the same IFS; the disk keeps /data, so slot.cfg survives it.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
vm="$root/qnx/build/vm"
log="$vm/console.log"
pidfile="$vm/output/qemu.pid"
port="${RELAY_VM_SSH_PORT:-2240}"
key="$root/qnx/build/ssh/id_ed25519"
ssh_opts=(-i "$key" -p "$port" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
  -o LogLevel=ERROR -o ConnectTimeout=5 -o BatchMode=yes)

running() {
  [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2> /dev/null
}

case "${1:-}" in
  start)
    if running; then
      echo "run_vm: already running (pid $(cat "$pidfile"))"
      exit 0
    fi
    mac="$(sed -n "s/^OPT_MACADDR='\(.*\)'/\1/p" "$vm/output/options")"
    kvm=(-cpu max)
    if [ -w /dev/kvm ]; then
      kvm=(-enable-kvm -cpu host)
    fi
    : > "$log"
    qemu-system-x86_64 -smp 2 "${kvm[@]}" -m 1G \
      -drive file="$vm/output/disk-qemu.vmdk",if=ide,id=drv0 \
      -netdev user,id=net0,hostfwd=tcp:127.0.0.1:"$port"-:22 \
      -device virtio-net-pci,netdev=net0,mac="$mac" \
      -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0 \
      -kernel "$vm/output/ifs.bin" \
      -display none -serial file:"$log" -pidfile "$pidfile" -daemonize
    echo "run_vm: QNX VM started (pid $(cat "$pidfile")), console $log, ssh 127.0.0.1:$port"
    ;;
  wait)
    pattern="$2"
    timeout="${3:-120}"
    for _ in $(seq "$timeout"); do
      if grep -a -q -E "$pattern" "$log" 2> /dev/null; then
        exit 0
      fi
      if ! running; then
        echo "run_vm: VM is not running" >&2
        exit 1
      fi
      sleep 1
    done
    echo "run_vm: timed out waiting for /$pattern/ in $log" >&2
    exit 1
    ;;
  ssh)
    shift
    exec ssh "${ssh_opts[@]}" root@127.0.0.1 "$@"
    ;;
  put)
    ssh "${ssh_opts[@]}" root@127.0.0.1 "cat > '$3'" < "$2"
    ;;
  stop)
    if running; then
      kill "$(cat "$pidfile")"
      echo "run_vm: stopped"
    fi
    rm -f "$pidfile"
    ;;
  *)
    sed -n '2,12p' "$0"
    exit 2
    ;;
esac
