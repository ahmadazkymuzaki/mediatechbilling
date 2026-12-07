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
            nth = int(os.environ.get('OCR_THREADS', max(1, min(4, os.cpu_count() or 2))))
            os.environ["OMP_NUM_THREADS"] = str(nth)
            os.environ["MKL_NUM_THREADS"] = str(nth)
            side = int(os.environ.get('OCR_MAX_SIDE', '640'))
            use_mkldnn = os.environ.get('OCR_MKLDNN', '1') != '0'
            base = dict(use_angle_cls=False, lang='en', show_log=False, use_gpu=False,
                        det_limit_side_len=side, det_limit_type='max', rec_batch_num=8,
                        det_model_dir=os.path.join(MODEL_DIR, 'det'),
                        rec_model_dir=os.path.join(MODEL_DIR, 'rec'),
                        cls_model_dir=os.path.join(MODEL_DIR, 'cls'))
            if use_mkldnn:
                try:
                    engine = PaddleOCR(enable_mkldnn=True, cpu_threads=nth, **base)
                    engine_name = "paddleocr-2.x"
                    # Verify MKLDNN works on actual inference (some CPUs fail only on first ocr() call)
                    import numpy as np
                    engine.ocr(np.full((64, 160, 3), 255, dtype=np.uint8), cls=False)
                    log("PaddleOCR 2.x loaded (mkldnn=True, threads=%d, side=%d)" % (nth, side))
                    return
                except Exception as e1:
                    log('mkldnn failed, falling back to enable_mkldnn=False:', e1)
            engine = PaddleOCR(enable_mkldnn=False, cpu_threads=nth, **base)
            engine_name = "paddleocr-2.x"
            log("PaddleOCR 2.x loaded (mkldnn=False, threads=%d, side=%d)" % (nth, side))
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
            engine = RapidOCR(det_limit_side_len=int(os.environ.get('OCR_MAX_SIDE', '720')), det_limit_type='max', **kw)
        except TypeError:
            kw.pop('intra_op_num_threads', None); kw.pop('inter_op_num_threads', None)
            engine = RapidOCR(**kw)
        engine_name = "rapidocr-onnx"
        return
    except Exception as e:
        errors.append("rapidocr: %s" % e)
    raise RuntimeError("; ".join(errors))


def detect(path):
    import cv2
    img = cv2.imread(path)
    scale = 1.0
    max_side = int(os.environ.get('OCR_MAX_SIDE', '640'))
    if img is not None:
        h, w = img.shape[:2]
        if max(h, w) > max_side:
            scale = max_side / float(max(h, w))
            img = cv2.resize(img, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)
    if engine_name == "paddleocr-2.x":
        res = engine.ocr(img if img is not None else path, cls=False)
        lines = (res[0] if res else None) or []
        inv = 1.0 / scale
        return [{"text": t[0], "mean": float(t[1]), "box": [[float(x) * inv, float(y) * inv] for x, y in b]} for b, t in lines]
    res, _ = engine(img if img is not None else path, use_cls=False)
    inv = 1.0 / scale
    return [{"text": t, "mean": float(s), "box": [[float(x) * inv, float(y) * inv] for x, y in b]} for b, t, s in (res or [])]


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

if len(sys.argv) > 2 and sys.argv[1] == '--bench':
    # usage: python scripts/paddle_ocr_worker.py --bench image.jpg  -> timing per threads/size
    for th in (1, 2, 4):
        for side in (480, 640, 960):
            os.environ['OCR_THREADS'] = str(th); os.environ['OCR_MAX_SIDE'] = str(side)
            engine = None; load_engine(); detect(sys.argv[2])
            t0 = time.time(); r = detect(sys.argv[2])
            print('[%s] threads=%d side=%d -> %dms, %d boxes' % (engine_name, th, side, int((time.time() - t0) * 1000), len(r)), file=_real_stdout, flush=True)
    sys.exit(0)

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
