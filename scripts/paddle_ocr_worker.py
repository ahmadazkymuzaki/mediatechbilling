#!/usr/bin/env python3
"""MediaTech persistent OCR worker (JSON lines over stdin/stdout; logs only on stderr).

States: STARTING -> READY -> (ERROR) -> STOPPED. Models are loaded once.
Engine order: PaddleOCR 2.x (if CPU has AVX) -> RapidOCR ONNX (PP-OCRv4, works without AVX).
"""
import json, os, sys, signal, time, traceback

_real_stdout = sys.stdout
sys.stdout = sys.stderr  # any library print() goes to stderr; protocol uses _real_stdout only
os.environ.setdefault("GLOG_minloglevel", "3")
os.environ.setdefault("FLAGS_allocator_strategy", "naive_best_fit")

ROOT = os.environ.get("OCR_PROJECT_ROOT") or os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
MODEL_DIR = os.environ.get("OCR_MODEL_DIR") or os.path.join(ROOT, "data", "ocr_models")
state = "STARTING"
engine = None
engine_name = None


def log(*a):
    print("[ocr-worker]", *a, file=sys.stderr, flush=True)


def reply(obj):
    _real_stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _real_stdout.flush()


def cpu_has_avx():
    if not sys.platform.startswith("linux"):
        return True
    try:
        with open("/proc/cpuinfo") as f:
            return " avx" in f.read()
    except Exception:
        return False


def find_onnx_models():
    base = os.path.join(ROOT, "node_modules", "@gutenye", "ocr-models", "assets")
    det = os.path.join(base, "ch_PP-OCRv4_det_infer.onnx")
    rec = os.path.join(base, "ch_PP-OCRv4_rec_infer.onnx")
    keys = os.path.join(base, "ppocr_keys_v1.txt")
    if all(os.path.exists(p) for p in (det, rec, keys)):
        return det, rec, keys
    return None


def load_engine():
    global engine, engine_name
    os.makedirs(MODEL_DIR, exist_ok=True)
    errors = []
    if os.environ.get("OCR_PY_ENGINE") != "rapidocr" and cpu_has_avx():
        try:
            from paddleocr import PaddleOCR
            engine = PaddleOCR(use_angle_cls=False, lang="en", show_log=False, use_gpu=False,
                               enable_mkldnn=False,
                               det_model_dir=os.path.join(MODEL_DIR, "det"),
                               rec_model_dir=os.path.join(MODEL_DIR, "rec"))
            engine_name = "paddleocr-2.x"
            return
        except Exception as e:
            errors.append("paddleocr: %s" % e)
            log("PaddleOCR unavailable:", e)
    try:
        from rapidocr_onnxruntime import RapidOCR
        kw = {}
        m = find_onnx_models()
        if m:
            kw = dict(det_model_path=m[0], rec_model_path=m[1], rec_keys_path=m[2])
        nthreads = max(1, min(4, (os.cpu_count() or 2)))
        kw.update(intra_op_num_threads=int(os.environ.get('OCR_THREADS', nthreads)), inter_op_num_threads=1)
        try:
            engine = RapidOCR(**kw)
        except TypeError:
            kw.pop('intra_op_num_threads', None); kw.pop('inter_op_num_threads', None)
            engine = RapidOCR(**kw)
        engine_name = "rapidocr-onnx"
        return
    except Exception as e:
        errors.append("rapidocr: %s" % e)
    raise RuntimeError("; ".join(errors))


def detect(path):
    if engine_name == "paddleocr-2.x":
        res = engine.ocr(path, cls=False)
        lines = (res[0] if res else None) or []
        return [{"text": t[0], "mean": float(t[1]), "box": [[float(x), float(y)] for x, y in b]} for b, t in lines]
    res, _ = engine(path, use_cls=False)
    return [{"text": t, "mean": float(s), "box": [[float(x), float(y)] for x, y in b]} for b, t, s in (res or [])]


def warmup():
    # first ONNX inference is slow (graph optimisation); pay it once at init, not on first scan
    try:
        import numpy as np, cv2, tempfile
        img = np.full((200, 600, 3), 255, dtype=np.uint8)
        cv2.putText(img, 'NIK 3302051234567890', (10, 100), cv2.FONT_HERSHEY_SIMPLEX, 1, (0, 0, 0), 2)
        fd, p = tempfile.mkstemp(suffix='.jpg'); os.close(fd)
        cv2.imwrite(p, img)
        t0 = time.time(); detect(p); os.remove(p)
        log('warmup inference %dms' % int((time.time() - t0) * 1000))
    except Exception as e:
        log('warmup skipped:', e)


def stop(*_):
    global state
    state = "STOPPED"
    log("STOPPED")
    sys.exit(0)


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)

log("STARTING (python %s, models %s)" % (sys.version.split()[0], MODEL_DIR))
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    rid = None
    try:
        msg = json.loads(line)
        rid = msg.get("id")
        t = msg.get("type")
        if t == "init":
            t0 = time.time()
            if engine is None:
                load_engine()
            warmup()
            state = "READY"
            reply({"id": rid, "ok": True, "status": state, "engine": engine_name, "backend": engine_name,
                   "initMs": int((time.time() - t0) * 1000)})
        elif t in ("ping", "health"):
            reply({"id": rid, "ok": True, "status": state, "engine": engine_name})
        elif t == "detect":
            if engine is None:
                load_engine()
                state = "READY"
            reply({"id": rid, "ok": True, "backend": engine_name, "boxes": detect(msg["imagePath"])})
        elif t == "shutdown":
            reply({"id": rid, "ok": True, "status": "STOPPED"})
            stop()
    except SystemExit:
        raise
    except BaseException as e:  # a bad image must never kill the worker
        log(traceback.format_exc())
        reply({"id": rid, "ok": False, "error": str(e)})
stop()
