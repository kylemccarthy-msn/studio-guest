# Vendored third-party script

`vdoninja-sdk-1.6.2.min.js` is NinjaSDK (VDO.Ninja SDK) 1.6.2, MPL-2.0, copied unchanged from
`https://unpkg.com/@vdoninja/sdk@1.6.2/vdoninja-sdk.min.js` on 2026-12-10 (the same version and URL the desk page,
`psnext/guest_call.py` `CALL["sdk_url"]`, uses).

sha256: `5b2f9f0800c398026e4ca92cda40a0a01069b42d6f4c504dfbcb9027e97a0934`

What the guest page does with it (guest/guest.js, "the call stage"): VIDEO-ONLY viewers of the studio and of the other
guests, created only after the call frame reports `transferred` (admission) and torn down on `reloading`, `hungup`,
leaving and page hide. The call itself, the hold, voices and the recording stay in the VDO.Ninja iframe.

Network it needs (guest/_headers and the page's meta CSP `connect-src`): `wss://wss.vdo.ninja` (signalling) and
`https://turnservers.vdo.ninja` (relay server list; the SDK falls back to its built-in list if this is unreachable).
Updating: replace the file, change the name and version here, in `SDK_FILE` in guest.js and in the desk's `sdk_url`
together, then run the guest harness (`devtools/guest_site/shots.mjs --only phase2`).
