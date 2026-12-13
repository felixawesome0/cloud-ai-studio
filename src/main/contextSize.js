'use strict';
// How much a model can remember at once (its context). Without a size set by you, the GPU machine takes the largest
// one that works: what the model was trained for, or less when the GPU's memory is too small for that.
// What it got is reported back and remembered here; until the first start a careful guess is used.

const GUESS = 24_576;
const key = (m) => `${m.hf || ''}::${m.file || ''}`;

/** The context of a model in tokens. @param {object} seen  key → tokens, from earlier starts */
function contextOf(m, seen = {}) {
  return Number(m && m.n_ctx) || (m && m.engine === 'gguf' ? Number(seen[key(m)]) || GUESS : 8192);
}

/**
 * Python, runs on the GPU machine: _cc_fit_ctx(path, size, free) → tokens.
 * path: the (first) GGUF file, size: bytes of all its parts, free: free memory of each GPU in bytes.
 * q8: the context is stored in 8-bit numbers (llama.cpp's q8_0), which fits nearly twice as much as 16-bit ones.
 */
const FIT_CTX = `
def _cc_gguf_meta(path):
    """The settings at the start of a GGUF file (numbers, short texts and short lists of numbers)."""
    import struct
    fmt = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}
    out = {}
    with open(path, "rb") as f:
        def num(t):
            s = struct.calcsize(fmt[t])
            return struct.unpack(fmt[t], f.read(s))[0]
        def text():
            return f.read(num(10)).decode("utf-8", "replace")
        if f.read(4) != b"GGUF":
            return out
        num(4)
        num(10)
        for _ in range(num(10)):
            k = text()
            t = num(4)
            if t == 8:
                out[k] = text()
            elif t == 9:
                et, n = num(4), num(10)
                if et == 8:
                    for _i in range(n):
                        f.seek(num(10), 1)
                elif n <= 4096:
                    out[k] = [num(et) for _i in range(n)]
                else:
                    f.seek(n * struct.calcsize(fmt[et]), 1)
            else:
                out[k] = num(t)
    return out

def _cc_fit_ctx(path, size, free, q8=True):
    """The largest context this model and this GPU memory allow (at least 8,192, unless the model was made for less)."""
    try:
        meta = _cc_gguf_meta(path)
        a = str(meta.get("general.architecture", "")) + "."
        trained = int(meta.get(a + "context_length") or 32768)
        layers = int(meta.get(a + "block_count") or 0)
        heads = meta.get(a + "attention.head_count") or 0
        heads = max(heads) if isinstance(heads, list) else int(heads)
        kv = meta.get(a + "attention.head_count_kv") or heads
        per_head = int(meta.get(a + "embedding_length") or 0) // max(1, heads)
        one = int(meta.get(a + "attention.key_length") or per_head) + int(meta.get(a + "attention.value_length") or per_head)
        q8 = q8 and not any(int(meta.get(a + k) or per_head) % 32 for k in ('attention.key_length', 'attention.value_length'))
        # q8_0 keeps 32 numbers in 34 bytes; 16-bit numbers take 2 bytes each
        per_token = (sum(kv) if isinstance(kv, list) else int(kv) * layers) * one * (34 / 32 if q8 else 2)
        if per_token > 0:
            per_token += 2048 * max(1, len(free))  # working memory that grows with the context, on each GPU
        room = sum(free) - size * 1.02 - 1.2e9 * max(1, len(free))
        fits = int(room / per_token) if per_token > 0 else 32768
        n = min(trained, max(8192, fits))
        return n if n == trained else n // 1024 * 1024
    except Exception as e:
        print("Could not work out the largest context (" + str(e)[:120] + "); using 16,384.", flush=True)
        return 16384

def _cc_gpu_free():
    """Free memory of each GPU in bytes."""
    import subprocess
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=20)
        return [float(l) * 1048576 for l in r.stdout.split() if l.strip()]
    except Exception:
        return []
`;

module.exports = { contextOf, contextKey: key, FIT_CTX, GUESS };
