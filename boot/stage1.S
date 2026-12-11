/*
 * stage1.S - first-stage boot loader for Rollback Relay.
 *
 * Local stand-in for the U-Boot A/B selector on the QNX/QEMU target.
 * It reads slot.cfg from the raw boot disk (LBA 1) and decides the boot slot
 * from that on-disk metadata alone - never from a QEMU launcher argument -
 * prints the slot banner on COM1, loads the selected slot image and jumps
 * to it, passing the chosen slot in BX (1 = A, 2 = B).
 *
 * Disk layout (512-byte sectors):
 *   LBA 0        stage1 (this boot sector)
 *   LBA 1        slot.cfg (key=value text)
 *   LBA 2..33    slot A image
 *   LBA 34..65   slot B image
 */
.code16
.section .text
.globl _start
_start:
    cli
    xorw %ax, %ax
    movw %ax, %ds
    movw %ax, %es
    movw %ax, %ss
    movw $0x7c00, %sp
    sti
    movb %dl, drive

    call serial_init

    /* reset the disk controller */
    xorw %ax, %ax
    movb drive, %dl
    int $0x13

    /* read slot.cfg (LBA 1) into 0x7e00 */
    movw $0x0201, %ax
    movw $0x7e00, %bx
    movw $2, %cx              /* CHS sector 2 = LBA 1 */
    xorw %dx, %dx
    movb drive, %dl
    int $0x13
    jc read_error

    /* default: slot A */
    movw $msg_a, %si
    movw $1, slot_value
    movw $2, img_lba

    /* scan slot.cfg for "slot_b_ok=1" at a line start (the count is the key
     * length + 1, so the value byte is still inside the sector) */
    movw $0x7e00, %di
    movw $502, %cx
scan:
    pushw %si
    pushw %cx
    pushw %di
    movw $key_b_ok, %si
    movw $10, %cx
    repe cmpsb
    popw %di
    popw %cx
    popw %si
    je check_value
    incw %di
    loop scan
    jmp banner

check_value:
    cmpb $'1', 10(%di)
    jne banner
    movw $msg_b, %si
    movw $2, slot_value
    movw $34, img_lba

banner:
    call puts
    movw $msg_meta, %si
    call puts
    movw $key_count_b, %si
    call print_kv
    movw $msg_space, %si
    call puts
    /* the rollback reason is only printed after a rollback */
    movw $key_reason, %si
    call print_kv

    /* load the slot image (SLOT_SECTORS sectors) at 0x1000:0000 */
    call load_slot
    jc read_error

    /* far jump to the slot image, passing the chosen slot in BX */
    movw $0x0000, jump_ptr
    movw $0x1000, jump_ptr+2
    movw slot_value, %bx
    ljmp *jump_ptr

/*
 * find_key: %si points at a NUL-terminated "key=" string. Scans the slot.cfg
 * sector (0x7e00) for it and returns %di one past the key, carry clear.
 * Not found: carry set. The scan is bounded by the sector.
 */
find_key:
    movw $0x7e00, %di
    movw $504, %cx
0:
    pushw %si
    pushw %cx
    pushw %di
    /* key length: up to the NUL, kept in %bp */
    movw %si, %bx
    xorw %bp, %bp
2:
    cmpb $0, (%bx)
    je 3f
    incw %bx
    incw %bp
    jmp 2b
3:
    movw %bp, %cx
    /* repe cmpsb leaves ZF set when the whole key matched - test it before
     * the pops, which do not touch flags but make the jump harder to read. */
    repe cmpsb
    je 4f
    popw %di
    popw %cx
    popw %si
    incw %di
    loop 0b
    stc
    ret
4:
    popw %di
    popw %cx
    popw %si
    addw %bp, %di             /* ...one past the key: at the value */
    clc
    ret

/* print_kv: print "key=value" for the "key=" at %si (nothing when absent).
 * find_key leaves %di one past the key, i.e. at the value, so the label is
 * printed by walking %si up to (not including) the NUL and the value is then
 * printed from %di. */
print_kv:
    call find_key
    jc 4f
    pushw %di                 /* the value */
    call puts                 /* the key, "key=", up to its NUL */
    popw %si
    /* a value ends at the end of its line */
1:
    movb (%si), %al
    cmpb $0, %al
    je 4f
    cmpb $'\n', %al
    je 4f
    call putc
    incw %si
    jmp 1b
4:
    ret



read_error:
    movw $msg_disk_error, %si
    call puts
halt:
    hlt
    jmp halt

/* load_slot: read SLOT_SECTORS sectors starting at img_lba into 0x1000:0 */
load_slot:
    movw $0x1000, %ax
    movw %ax, %es
    xorw %bx, %bx
    movw img_lba, %ax
    movw $SLOT_SECTORS, %cx
1:
    pushw %cx
    pushw %bx
    call lba_to_chs
    movw $0x0201, %ax
    int $0x13
    popw %bx
    popw %cx
    jc 2f
    incw img_lba
    addw $512, %bx
    loop 1b
    clc
2:
    ret

/* lba_to_chs: input LBA in %ax, drive in drive; output dh=head, cl=sector, ch=cyl, dl=drive.
 * Uses the standard BIOS geometry (63 sectors/track, 16 heads) that QEMU's
 * SeaBIOS applies to a raw disk - any other geometry reads the wrong sector. */
lba_to_chs:
    pushw %bx
    pushw %ax
    xorw %dx, %dx
    movw $63, %bx
    divw %bx                  /* ax = lba / 63, dx = lba % 63 */
    incw %dx
    movb %dl, %cl             /* sector (1-based) */
    xorw %dx, %dx
    movw $16, %bx
    divw %bx                  /* ax = cylinder, dx = head */
    movb %dl, %dh
    movb %al, %ch
    movb drive, %dl
    popw %ax
    popw %bx
    ret

/* puts: print NUL-terminated string at %si on COM1 */
puts:
    lodsb
    testb %al, %al
    jz 1f
    call putc
    jmp puts
1:
    ret

/* putc: send %al to COM1 */
putc:
    pushw %ax
    pushw %dx
wait_tx:
    movw $0x3fd, %dx
    inb %dx, %al
    testb $0x20, %al
    jz wait_tx
    popw %dx
    popw %ax
    movw $0x3f8, %dx
    outb %al, %dx
    ret

serial_init:
    /* 115200 baud at the default divisor (1) - what QEMU's COM1 expects;
     * 8N1, FIFO on, modem control lines up. */
    movw $0x3fb, %dx
    movb $3, %al
    outb %al, %dx
    movw $0x3fa, %dx
    movb $0xc7, %al
    outb %al, %dx
    movw $0x3fc, %dx
    movb $3, %al
    outb %al, %dx
    ret

/* data */
.set SLOT_SECTORS, 32

drive:      .byte 0
slot_value: .word 1
img_lba:    .word 2
jump_ptr:   .word 0x0000, 0x1000

msg_a:      .asciz "Booting slot A\r\n"
msg_b:      .asciz "Booting slot B\r\n"
key_b_ok:   .ascii "slot_b_ok="
key_count_b: .asciz "boot_count_b="
key_reason: .asciz "rollback_reason="
msg_meta:   .asciz "slot metadata: "
msg_space:  .asciz " "
msg_nl:     .asciz "\r\n"
msg_disk_error: .asciz "disk read error\r\n"

.org 510
.word 0xaa55
