import React, { useCallback, useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { invoke } from "../lib/bridge.js";
import { ConstellationBackdrop } from "./ConstellationBackdrop.jsx";

const clockOf = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// A 3D globe (or flat map, by the mode button) centred on the place, with the latest radar draped over it as a loop of
// frames. CesiumJS runs in its own page inside a frame (public/globe.html): it needs a looser security policy than the app,
// so it gets one of its own and no access to the app's bridge. The two talk by messages: the app sends the place, the
// token and the radar frames; the globe says when it is ready or has failed. The globe only ever shows data: satellite
// imagery from Cesium ion, rain from RainViewer, a marker at the place's coordinates. Nothing on it is drawn from a model.
export function WeatherGlobe({ lat, lon, place }) {
  const frameEl = useRef(null);
  const videoEl = useRef(null);
  const [phase, setPhase] = useState("loading"); // loading | ready | error
  const [error, setError] = useState("");
  const [radarOn, setRadarOn] = useState(true);
  const [playing, setPlaying] = useState(true);
  const [frame, setFrame] = useState(0);
  const [radar, setRadar] = useState(null);
  const [cameras, setCameras] = useState([]);
  const [camerasOn, setCamerasOn] = useState(true);
  const [shapes, setShapes] = useState([]);
  const [warningsOn, setWarningsOn] = useState(true);
  const [buildingsOn, setBuildingsOn] = useState(false);
  const [cam, setCam] = useState(null); // { id, name }
  const [camFrame, setCamFrame] = useState("");

  const post = useCallback((m) => {
    const w = frameEl.current && frameEl.current.contentWindow;
    if (w) w.postMessage(m, "*");
  }, []);

  useEffect(() => {
    let dead = false;
    const onMessage = async (e) => {
      if (!frameEl.current || e.source !== frameEl.current.contentWindow) return;
      const m = e.data || {};
      if (m.type === "ready") {
        const [cfg, rv] = await Promise.all([
          invoke("weather_globe_config").catch(() => ({ token: "" })),
          invoke("weather_radar").catch(() => null),
        ]);
        if (dead) return;
        setRadar(rv && rv.frames && rv.frames.length ? rv : null);
        if (rv && rv.frames && rv.frames.length) {
          const past = rv.frames.filter((f) => !rv.nowcastFrom || f.time < rv.nowcastFrom).length;
          setFrame(Math.max(0, past - 1)); // start on the newest observed frame, not on a forecast one
        }
        post({
          type: "init",
          lat,
          lon,
          place,
          token: (cfg && cfg.token) || "",
          radar: rv && rv.frames ? { host: rv.host, frames: rv.frames } : null,
        });
      } else if (m.type === "started") {
        setPhase("ready");
        const list = await invoke("map_cameras", { lat, lon }).catch(() => []);
        if (dead || !Array.isArray(list) || !list.length) return;
        setCameras(list);
        post({ type: "cameras", cameras: list });
        post({ type: "focus", lat, lon });
      } else if (m.type === "buildings-error") {
        setBuildingsOn(false);
        setError(String(m.message || "3D buildings unavailable"));
      } else if (m.type === "camera") {
        setCamFrame("");
        setCam({ id: String(m.id), name: String(m.name || "") });
      } else if (m.type === "error") {
        setError(String(m.message || "The globe stopped"));
        setPhase((p) => (p === "ready" ? p : "error"));
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      dead = true;
      window.removeEventListener("message", onMessage);
    };
  }, [lat, lon, place, post]);

  // One radar frame at a time; the rest stay loaded but invisible so the loop does not stutter.
  useEffect(() => {
    if (phase === "ready") post({ type: "frame", index: frame, on: radarOn });
  }, [frame, radarOn, phase, post]);

  // Warning outlines, renewed while the map is open.
  useEffect(() => {
    if (phase !== "ready") return undefined;
    let live = true;
    const pull = () => invoke("map_warnings", { lat, lon }).then((s) => {
      if (!live || !Array.isArray(s)) return;
      setShapes(s);
      post({ type: "warnings", shapes: s });
    }).catch(() => {});
    pull();
    const t = setInterval(pull, 120000);
    return () => { live = false; clearInterval(t); };
  }, [phase, lat, lon, post]);

  const toggleCameras = () => {
    const on = !camerasOn;
    setCamerasOn(on);
    post({ type: "layer", name: "cameras", on });
    if (on) post({ type: "focus", lat, lon });
    else setCam(null);
  };
  const toggleBuildings = () => {
    const on = !buildingsOn;
    setBuildingsOn(on);
    post({ type: "buildings", on, lat, lon });
  };
  const toggleWarnings = () => {
    const on = !warningsOn;
    setWarningsOn(on);
    post({ type: "layer", name: "warnings", on });
  };

  // The open camera: its still at once, then the live stream, kept as close to the live edge as the stream allows.
  // If the stream fails the still keeps renewing.
  useEffect(() => {
    if (!cam) return undefined;
    let live = true;
    let timer = null;
    const pull = () => invoke("camera_frame", { id: cam.id }).then((src) => { if (live) setCamFrame(src); }).catch(() => {});
    pull();
    const hls = new Hls({ enableWorker: false, lowLatencyMode: true, liveSyncDurationCount: 1, liveMaxLatencyDurationCount: 3, maxLiveSyncPlaybackRate: 1.5, backBufferLength: 0 });
    hls.on(Hls.Events.ERROR, (_e, d) => { if (d.fatal && !timer) { hls.destroy(); timer = setInterval(pull, 5000); } });
    invoke("camera_stream", { id: cam.id }).then((url) => {
      if (!live || !videoEl.current) return;
      hls.loadSource(url);
      hls.attachMedia(videoEl.current);
      hls.on(Hls.Events.FRAG_BUFFERED, () => { if (videoEl.current?.paused) videoEl.current.play().catch(() => {}); });
    }).catch(() => {});
    return () => { live = false; clearInterval(timer); hls.destroy(); };
  }, [cam]);

  const count = radar ? radar.frames.length : 0;
  useEffect(() => {
    if (!playing || !radarOn || count < 2 || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
      return undefined;
    // Schedule radar frames with requestAnimationFrame + clamped dt (<= 50ms) per canvas-anim-ts law.
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const STEP_SEC = 0.8;
    const tick = (now) => {
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
      last = now;
      if (!document.hidden) {
        acc += dt;
        if (acc >= STEP_SEC) {
          acc -= STEP_SEC;
          setFrame((f) => (f + 1) % count);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, radarOn, count]);

  const f = radar ? radar.frames[frame] : null;
  const ahead = f && radar.nowcastFrom && f.time >= radar.nowcastFrom;

  return (
    <div className="wg" aria-label={`3D Weather Globe for ${place}`}>
      <iframe ref={frameEl} className="wg__map" src="./globe.html" title={`Globe centred on ${place}`} />

      {cam ? (
        <figure className="wg__cam">
          <video key={cam.id} ref={videoEl} className="wg__cam-video" poster={camFrame || undefined} autoPlay muted playsInline aria-label={cam.name} />
          <figcaption><span className="wg__cam-live mono">Live</span><span className="wg__cam-name">{cam.name}</span><button type="button" className="wg__cam-x" aria-label="Close camera" onClick={() => setCam(null)}>&times;</button></figcaption>
        </figure>
      ) : null}

      {phase === "loading" ? (
        <>
          <ConstellationBackdrop density={6} speed={12} linkDist={100} opacity={0.5} />
          <div className="wg__note mono">Loading instrument map…</div>
        </>
      ) : null}

      {phase === "error" ? (
        <div className="wg__note wg__note--err mono" role="alert">
          Offline: the 3D globe is unavailable. Weather report remains active.
          {error ? ` (${error})` : ""}
        </div>
      ) : null}

      {phase === "ready" ? (
        <div className="wg__bar">
          <div className="wg__controls">
            <button type="button" className="wg__btn" onClick={() => post({ type: "home" })}>
              Home
            </button>
            <div className="wg__layers" role="group" aria-label="Map layers">
            <button
              type="button"
              className={`wg__btn ${radarOn ? "on" : ""}`}
              onClick={() => setRadarOn((v) => !v)}
              aria-pressed={radarOn}
              disabled={!count}
            >
              Radar
            </button>
            {cameras.length ? (
              <button type="button" className={`wg__btn ${camerasOn ? "on" : ""}`} onClick={toggleCameras} aria-pressed={camerasOn}>
                Cameras <span className="wg__count">{cameras.length}</span>
              </button>
            ) : null}
            <button type="button" className={`wg__btn ${buildingsOn ? "on" : ""}`} onClick={toggleBuildings} aria-pressed={buildingsOn}>
              Buildings
            </button>
            <button type="button" className={`wg__btn ${warningsOn ? "on" : ""}`} onClick={toggleWarnings} aria-pressed={warningsOn}>
              Warnings{shapes.length ? <span className="wg__count">{shapes.length}</span> : null}
            </button>
            </div>
            {count > 1 ? (
              <button
                type="button"
                className="wg__btn"
                onClick={() => setPlaying((p) => !p)}
                disabled={!radarOn}
              >
                {playing ? "Pause" : "Play"}
              </button>
            ) : null}
            {count > 1 ? (
              <input
                type="range"
                className="wg__scrubber"
                min="0"
                max={count - 1}
                value={frame}
                disabled={!radarOn}
                onChange={(e) => {
                  setPlaying(false);
                  setFrame(Number(e.target.value));
                }}
                aria-label="Radar time scrubber"
              />
            ) : null}
          </div>

          <div className="wg__meta">
            {count > 0 && radarOn && f ? (
              <div className="wg__frame-readout mono">
                <span className={`wg__badge ${ahead ? "wg__badge--forecast" : "wg__badge--live"}`}>
                  {ahead ? "FORECAST" : "OBSERVED"}
                </span>
                <span className="wg__time">{clockOf(f.time)}</span>
              </div>
            ) : (
              <span className="wg__time mono">{!count ? "No radar frames" : "Radar paused"}</span>
            )}

            {/* Radar Intensity Legend */}
            <div className="wg__legend mono" aria-label="Precipitation intensity legend">
              <span className="wg__legend-item"><i className="wg__swatch wg__swatch--light" />Light</span>
              <span className="wg__legend-item"><i className="wg__swatch wg__swatch--mod" />Mod</span>
              <span className="wg__legend-item"><i className="wg__swatch wg__swatch--heavy" />Heavy</span>
              <span className="wg__legend-item"><i className="wg__swatch wg__swatch--severe" />Severe</span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
