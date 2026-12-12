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
 *   LBA 1        slot.cfg (key=value text + checksum line)
 *   LBA 2..33    slot A image
 *   LBA 34..65   slot B image
 *
 * slot.cfg is only trusted when it is structurally complete:
 *   - every key is at the START of its line (a key name inside a value never
 *     counts);
 *   - slot_b_ok=1 appears exactly once;
 *   - the last non-empty line is checksum=<16 hex>.
 * Anything else boots slot A, the same safe default as boot/uboot/boot.cmd.
 * A torn write loses the tail of the file, and the tail is the checksum line,
 * so a torn slot.cfg never selects slot B.
 *
 * What this sector does NOT do: recompute the SHA-256 of the payload. The
 * digest is verified by src/slotcfg.ts on the device before the rename, and
 * this sector checks the structure that a torn write breaks. See README.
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

    /* default: slot A (the banner string is loaded again at `banner`: the
     * scan below uses %si for the sector pointer) */
    movw $1, slot_value
    movw $2, img_lba

    /* ---- structural check of slot.cfg ---------------------------------- */
    movw $0, has_cs           /* set by a well-formed trailing checksum line */
    movw $0, b_ok_count       /* number of slot_b_ok=1 lines                 */
    movw $0x7e00, %si
line_loop:
    movb (%si), %al
    cmpb $0, %al
    je lines_done
    cmpb $'\n', %al
    je next_line
    /* A non-empty line: only the LAST non-empty line may be the checksum. */
    movw $0, has_cs

    pushw %si
    movw $key_b_ok, %di
    call prefix
    jc 1f
    cmpb $'1', (%si)
    jne 1f
    incw b_ok_count
1:
    popw %si

    pushw %si
    movw $key_checksum, %di
    call prefix
    jc 2f
    /* exactly 16 hex digits, then end of line */
    movw $16, %cx
3:
    lodsb
    call is_hex
    jc 2f
    loop 3b
    lodsb
    cmpb $0, %al
    je 4f
    cmpb $'\n', %al
    jne 2f
4:
    movw $1, has_cs
2:
    popw %si

next_line:
    /* advance past the rest of this line */
    lodsb
    cmpb $0, %al
    je lines_done
    cmpb $'\n', %al
    jne next_line
    jmp line_loop

lines_done:
    movw $msg_a, %si
    cmpw $1, has_cs
    jne banner
    cmpw $1, b_ok_count
    jne banner
    movw $msg_b, %si
    movw $2, slot_value
    movw $34, img_lba

banner:
    /* One banner, the slot that was decided. The slot metadata line (boot
     * counts, rollback reason) is printed by the U-Boot selector instead
     * (boot/uboot/boot.cmd), which has room for it. */
    call puts

    /* load the slot image (SLOT_SECTORS sectors) at 0x1000:0000 */
    call load_slot
    jc read_error

    /* far jump to the slot image, passing the chosen slot in BX */
    movw $0x0000, jump_ptr
    movw $0x1000, jump_ptr+2
    movw slot_value, %bx
    ljmp *jump_ptr

/*
 * prefix: %si points at a line, %di at a NUL-terminated key. Carry clear and
 * %si one past the key when the line STARTS with it; carry set otherwise
 * (%si unchanged on failure is not guaranteed - callers save it).
 */
prefix:
    pushw %di
1:
    movb (%di), %al
    cmpb $0, %al
    je 2f
    cmpb (%si), %al
    jne 3f
    incw %di
    incw %si
    jmp 1b
2:
    popw %di
    clc
    ret
3:
    popw %di
    stc
    ret

/* is_hex: carry clear when %al is 0-9a-f, set otherwise. */
is_hex:
    cmpb $'0', %al
    jb 1f
    cmpb $'9', %al
    jbe 2f
    cmpb $'a', %al
    jb 1f
    cmpb $'f', %al
    jbe 2f
1:
    stc
    ret
2:
    clc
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
has_cs:     .word 0
b_ok_count: .word 0

msg_a:      .asciz "Booting slot A\r\n"
msg_b:      .asciz "Booting slot B\r\n"
key_b_ok:   .asciz "slot_b_ok="
key_checksum: .asciz "checksum="
msg_disk_error: .asciz "disk read error\r\n"

.org 510
.word 0xaa55
