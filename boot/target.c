/*
 * target.c - the QNX-side image loaded by stage1.S.
 *
 * Local stand-in for the QNX startup + relayd boot of a slot: prints the
 * QNX-style boot log and the relayd readiness line on COM1, then reports
 * the slot it was loaded as through the QEMU test-exit device so the boot
 * harness can assert which slot actually ran.
 *
 * The slot, boot count and rollback reason of the last boot are printed by
 * the boot selector (boot/uboot/boot.cmd, "slot metadata: ..."), which is
 * where slot.cfg is read - this image stays a minimal freestanding payload.
 *
 * Built freestanding (no libc) with -m16 -fno-pic -fno-pie and linked at
 * offset 0 of the load segment. It runs with DS=ES=SS=0x1000, so every
 * address is a small 16-bit offset (see boot/target.ld). QNX target builds
 * use the same source through `qcc -Vgcc_ntox86_64` (target/qnx/aa.build).
 */
typedef unsigned char u8;
typedef unsigned short u16;

#define COM1 0x3f8
#define SLOT_MARKER 0x1234
#define SLOT_A 1
#define SLOT_B 2

static inline void outb(u16 port, u8 value) {
    __asm__ volatile("outb %0, %1" : : "a"(value), "Nd"(port));
}

static inline u8 inb(u16 port) {
    u8 value;
    __asm__ volatile("inb %1, %0" : "=a"(value) : "Nd"(port));
    return value;
}

static void putc(char c) {
    /* COM1 is I/O-mapped: wait for the transmit holding register to drain
     * by reading the line status register through `inb`, not memory. */
    while (!(inb(COM1 + 5) & 0x20)) {
    }
    outb(COM1, (u8)c);
}

static void puts(const char *s) {
    for (;;) {
        char c = *s++;
        if (!c) {
            return;
        }
        putc(c);
    }
}

static void slot_banner(u16 slot) {
    /* The slot comes from stage1, which decided it by reading slot.cfg on
     * the boot disk - never from the command line. */
    puts("[slot image] startup-x86_64: pid 1\n");
    puts("[slot image] pps: /pps/relay/update\n");
    if (slot == SLOT_B) {
        puts("[slot image] relayd: slot B image\n");
    } else {
        puts("[slot image] relayd: slot A image\n");
    }
}

static void exit_qemu(u16 code) {
    outb(0xf4, (u8)code);
}

/* Slot reported by stage1: 1 = A, 2 = B. Initialized (not .bss): a flat
 * binary carries no zero-fill, so .bss would not exist in the image. */
static volatile u16 boot_slot = SLOT_A;

void main(void) {
    /* A fixture, not QNX: the real QNX 8.0 target is qnx/ (mkqnximage VM). */
    puts("\r\nboot fixture (16-bit stand-in, not QNX)\r\n");
    slot_banner(boot_slot);
    puts("relayd: ready\r\n");
    exit_qemu(SLOT_MARKER);
    for (;;) {
    }
}

/* Freestanding entry.
 *
 * stage1 loads the image at 0x1000:0 and far-jumps there, passing the
 * chosen slot (1 = A, 2 = B) in BX. DS, ES and SS are based at the load
 * segment so that image offsets are 16-bit; the stack sits at the top of
 * the segment, above the image. */
__asm__(
    ".section .text.start\n"
    ".globl _start\n"
    "_start:\n"
    "  cli\n"
    "  movw $0x1000, %ax\n"
    "  movw %ax, %ds\n"
    "  movw %ax, %es\n"
    "  movw %ax, %ss\n"
    "  movw $0xfffe, %sp\n"
    "  movw %bx, boot_slot\n"
    "  call main\n"
    "  hlt\n"
    "1: jmp 1b\n");
