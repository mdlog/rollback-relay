/* Link the slot image at offset 0 of its load segment.
 *
 * stage1.S loads the image at 0x1000:0 and jumps there, and the image runs
 * with DS=ES=SS=0x1000. Every image address is therefore a small 16-bit
 * offset: no 64K wrap, and both 16-bit and 32-bit (.code16gcc's 0x67
 * address-size override) memory operands resolve to the same byte.
 *
 * Everything goes into one contiguous output section: the flat binary is
 * loaded verbatim, so any gap between output sections would shift code and
 * rodata relative to their link addresses. */
ENTRY(_start)
SECTIONS
{
  . = 0x0000;
  .image : {
    *(.text.start)
    *(.text*)
    *(.rodata*)
    *(.data*)
    *(.bss*)
    *(COMMON)
  }
}
