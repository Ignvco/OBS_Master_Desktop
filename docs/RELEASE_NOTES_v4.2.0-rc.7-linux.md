# OBS MASTER V5.0 — Linux Broadcast Production Edition RC.7 (`v4.2.0-rc.7-linux`)

**Classification:** Pre-release (`4.2.0-rc.7` / Debian `4.2.0~rc7`)
**Operational Status:** **Production baseline approved for `BROADCAST-01`** · **Feature Freeze active**
**Platform:** Linux AMD64 (Xubuntu / Ubuntu 24.04 LTS, XFCE / X11)
**Product Line:** Independent `linux` branch (preserves original OBS MASTER V4.2 Windows Edition untouched on `main`)

---

## Key Capabilities & Hardening Included in RC.7

- **Native Linux Architecture:** Packaged with `@electron/packager` `20.3.1` + Electron `45.8.1` (`sandbox: true`, `contextIsolation: true`, `webSecurity: true`, `chrome-sandbox` `04755`), zero bundled npm build tools, zero privileged maintainer scripts, and FHS `/opt/obs-master` layout.
- **Independent Graphics Engine:** Decoupled local HTTP/SSE server (`127.0.0.1:3000`) serving OBS Browser Sources independently of the Electron UI lifecycle.
- **Transactional Content Persistence:** Asynchronous atomic storage with `fsync`, `schemaVersion: 2`, `SingleWriterLock`, safe backup/restore guards, and strict draft vs. published isolation.
- **Broadcast Guardian & Operational Profiles:** Centralized safety policies, read-only audio observation, honest preflight engine, and session-scoped output profiles without altering OBS Studio profiles.
- **Ownership-Verified Emergency Clear:** Hides only verified OBS MASTER Browser Sources (by URL origin and overlay identity) while preserving cameras, audio, backgrounds, and third-party sources, reporting structured `ALL_CLEAR` / `PARTIAL` / `OBS_DISCONNECTED` outcomes with audit logging.
- **Policy B Protected Studio Mode Transitions (TOCTOU Hardened):** Single-use explicit auditable confirmation bound to exact OBS session, generation, scene collection, Program/Preview scenes & UUIDs, transition name/duration, and graph revision; monotonic `15 s` TTL + `5 s` per-RPC timeout; `GetSceneList` executed last during live revalidation; zero cached fallback as fresh proof; intermediate foreign event detection (`InputSettingsChanged`, Preview round-trips, external transitions); `PARTIAL` reporting without blind revert after `SetCurrentSceneTransition`; and `OUTCOME_UNKNOWN` without automatic retries.
- **Automatic Reconnection & Visibility Reconciliation:** Session-scoped visibility reporting, bounded read-only freshness checks, circuit breaker, and zero command replay across reconnects.
- **Stability Certification:** `11/11` operational checkpoints and `1800 s` Endurance test (`361/361` valid samples, `0` disconnections, `0` pending writes, `22/22 PASS`) completed on `BROADCAST-01`, backed by `418/418 PASS` pre-release automated checks.

---

## Official Certified Installer & Verification

| Asset | Value |
| :--- | :--- |
| **Package** | `obs-master_4.2.0~rc7_amd64.deb` |
| **Version / Architecture** | `4.2.0~rc7` / `amd64` |
| **Exact Size** | `106,761,528` bytes |
| **Official SHA-256** | `eebb92a1c248cb710d4aa7ba0dd2a11922110b6c35aa5a58355d62975f34494f` |
| **Certified Source Commit** | `7c5f1c0c0ce6a0b5163f131c94cfee92117563e8` (`v4.2.0-rc.7-linux`) |

### Installation Instructions (Ubuntu / Xubuntu 24.04 LTS AMD64)

```bash
sha256sum -c SHA256SUMS.txt
sudo apt install ./obs-master_4.2.0~rc7_amd64.deb
```

---

## Validated Compatibility & Known Limitations

- **Validated Environment:** Xubuntu 24.04.5 LTS (`amd64`, XFCE/X11), OBS Studio `32.2.0-0obsproject1~noble` (`obs-websocket` v5), PipeWire/WirePlumber, GNOME Keyring, SonoBus `1.7.2-0`.
- **Known Limitations:** Certified for the defined `BROADCAST-01` environment; does not guarantee compatibility across all Linux distributions, hardware-agnostic disaster recovery, or server-side atomicity inside OBS WebSocket v5 if OBS Studio is mutated externally after a local transition trigger is sent.
- **Documented Non-Blocking P2 Items (Feature Freeze):** `OPT-RC7-01`, `UX-RC7-01`, `UX-RC7-02` (`0` P0, `0` P1).
