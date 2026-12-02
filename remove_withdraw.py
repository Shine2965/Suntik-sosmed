import re
import sys

if len(sys.argv) != 3:
    print("Pemakaian: python3 remove_withdraw.py <input.html> <output.html>")
    sys.exit(1)

src, dst = sys.argv[1], sys.argv[2]
text = open(src, encoding="utf-8").read()
original_len = len(text)

# ---------- 1. HTML: section "Pencairan Saldo" di halaman profil ----------
idx_start = text.index("💸 Pencairan Saldo")
start = text.rfind('<div class="section">', 0, idx_start)
idx_end = text.index("💸 Mutasi Saldo Saya", idx_start)
end = text.rfind('<div class="section">', 0, idx_end)
if start == -1 or end == -1 or end <= start:
    sys.exit("Gagal menemukan batas section Pencairan Saldo")
text = text[:start] + text[end:]

# ---------- 2. HTML: section "Permintaan Pencairan User" di panel owner ----------
idx_owner = text.index("💸 Permintaan Pencairan User")
start = text.rfind("\n", 0, idx_owner)  # awal baris judul
btn_idx = text.index("onclick=\"loadOwnerWithdrawals()\"", idx_owner)
end = text.index("</button>", btn_idx) + len("</button>")
text = text[:start] + text[end:]

# ---------- 3. JavaScript: hapus definisi fungsi ----------
names = [
    "toggleWithdrawHistory", "loadWithdrawHistory", "renderWithdrawHistory",
    "openWithdrawDialog", "loadOwnerWithdrawals", "approveWithdrawRequest",
    "rejectWithdrawRequest",
]
fn_pattern = re.compile(r"^(async\s+)?function\s+(" + "|".join(names) + r")\s*\(")

lines = text.split("\n")
out = []
i = 0
removed_fns = 0
while i < len(lines):
    line = lines[i]
    if fn_pattern.match(line):
        removed_fns += 1
        # satu baris (contoh: function x() { ... }) atau blok sampai "}" di kolom 0
        if line.count("{") == line.count("}"):
            i += 1
        else:
            i += 1
            while i < len(lines) and lines[i].rstrip() != "}":
                i += 1
            i += 1  # lewati baris "}"
        continue
    out.append(line)
    i += 1
text = "\n".join(out)

# ---------- 4. JavaScript: hapus pemanggilan & referensi ----------
text = text.replace("loadOwnerWithdrawals(); ", "")
lines = text.split("\n")
lines = [
    l for l in lines
    if "loadWithdrawHistory()" not in l and "wdSaldo" not in l
]
text = "\n".join(lines)

# ---------- 5. Simpan & verifikasi ----------
open(dst, "w", encoding="utf-8").write(text)

print(f"Selesai. {original_len} -> {len(text)} karakter.")
print(f"Fungsi dihapus: {removed_fns} dari {len(names)}")

leftover = [
    (n + 1, l.strip()[:120])
    for n, l in enumerate(text.split("\n"))
    if re.search(r"withdraw", l, re.I) and not l.strip().startswith(".")
    and "{" not in l.split("withdraw")[0][:0]  # tampilkan semua, CSS dicek manual
]
if leftover:
    print("\nSisa referensi 'withdraw' (cek manual, bisa CSS yang tidak masalah):")
    for n, l in leftover[:30]:
        print(f"  baris {n}: {l}")
else:
    print("Tidak ada sisa referensi 'withdraw'.")
