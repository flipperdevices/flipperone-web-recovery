# Rockusb UFS extensions for the Flipper One web recovery

The web recovery page (`web-flasher/`) writes the boot chain of a Flipper One
over the recovery U-Boot's rockusb gadget. The layout it writes is the one the
FlipperOS installer writes (flipperos-installer `src/core/install.rs`,
`config/flipperos-ufs.toml`):

| UFS LU | Name      | Size    | What the page writes                                        |
|--------|-----------|---------|-------------------------------------------------------------|
| 0      | system    | rest    | GPT (4 KiB blocks), boot menu `bootmenu-falcon.itb` at byte 32 KiB (= start of the `loader` partition) |
| 1      | u-boot-a  | 16 MiB  | `u-boot-rockchip.bin` at byte 32 KiB (boot LU A)            |
| 2      | u-boot-b  | 16 MiB  | same, boot LU B                                             |
| 3      | recovery  | 128 MiB | `recovery-falcon.itb` at byte 0                             |

Today rockusb only reaches the first SCSI disk behind the UFS host (LU 0), and
there is no way to select the boot LU or provision the device. These are the
additions the page needs. Every number below is a proposal; change it if
something fits U-Boot better, and update this file.

## 1. LU addressing: CBW `bCBWLUN`

When the current storage is UFS (12), the CBW's LUN byte (offset 13) selects
the UFS logical unit for ReadLBA (0x14), WriteLBA (0x15), EraseLBA (0x25) and
ReadFlashInfo (0x1A). LUN 0 keeps today's behaviour, so existing hosts are
unaffected. A LUN with no enabled LU fails the command (CSW status 1).

Sectors stay 512 bytes on the wire whatever the LU block size, as today
(partial 4 KiB blocks read-modify-written).

## 2. 0xF0 UfsInfo (device to host, 64 bytes)

CDB: code 0xF0, transferLength 64, direction in.

| Offset | Size | Field |
|--------|------|-------|
| 0      | 4    | magic "FUFS" |
| 4      | 1    | version = 1 |
| 5      | 1    | bBootEnable (device descriptor) |
| 6      | 1    | bBootLunEn attribute: 0 none, 1 A, 2 B |
| 7      | 1    | number of LUs reported below (4) |
| 8      | 1    | 1 if the configuration matches the Flipper scheme in `flipperos-ufs.toml`, else 0 |
| 9      | 7    | reserved |
| 16     | 12 × 4 | per LU 0..3: bLUEnable (1), bBootLunID (1), bLogicalBlockSize as log2 (1), bMemoryType (1), capacity in 512-byte sectors (u32 LE), reserved (4) |

"Matches" means: LU 0 normal and the largest, LU 1 boot A and LU 2 boot B
(enhanced1, at least 16 MiB each), LU 3 enhanced1 at least 128 MiB, bBootEnable 1.

## 3. 0xF1 UfsSetBootLun (no data)

CDB: code 0xF1, opcode byte = 1 (A) or 2 (B). Writes the `bBootLunEn`
attribute. The page calls it only after the boot LU it wrote has been read
back and verified.

## 4. 0xF2 UfsProvision (no data, destructive)

CDB: code 0xF2, address field (bytes 2..5) = magic 0x464C4950 ("FLIP") as a
guard against stray commands. Writes the Configuration Descriptor for the
Flipper scheme (port `flipperos-ufs.toml` and `src/core/provision.rs`:
bBootEnable 1, LU 0 normal taking the rest, LU 1/2 boot A/B enhanced1 16 MiB,
LU 3 enhanced1 128 MiB, 4 KiB blocks, thin provisioning, WriteBooster shared
max, everything else as Rockchip's usbplug writes it), sets bBootLunEn to A,
then resets the UFS host and rescans, so the new LUs are usable without
reconnecting. Fails with CSW status 1 if the device refuses. The CSW may take
several seconds.

## Page sequence (step 3)

1. SwitchStorage 12, then UfsInfo. If the configuration doesn't match, UfsProvision
   (covered by the same "all data will be erased" confirmation), then UfsInfo again.
2. EraseLBA over all of LU 0.
3. Write the GPT on LU 0: protective MBR, partitions `loader` [32 KiB, 60 MiB),
   `metadata` [60 MiB, 64 MiB), `root` [64 MiB, end] (legacy BIOS bootable), with
   type GUIDs and 4 KiB LBAs as in the installer's `write_gpt`.
4. Write `bootmenu-falcon.itb` to LU 0 at byte 32 KiB.
5. Write `u-boot-rockchip.bin` to the boot LU that is not active, at byte 32 KiB,
   read it back and compare, then UfsSetBootLun to it.
6. Write `recovery-falcon.itb` to LU 3 at byte 0.
7. DeviceReset 0 (boot the system).
