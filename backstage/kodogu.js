// 銀幕一座の開運小道具ゲーム（小道具箱から起動）
// 縦長のゲームなので、楽屋のキャンバスではなく全画面の iframe で重ねて表示する。
// 「おわる」を選ぶと中から postMessage が届くので、それを合図に閉じて楽屋へ戻す。
// ゲーム本体は ~/projects/hannya-game で作り、build.py --site で kodogu/index.html に書き出す。
window.Kodogu = (() => {
  let frame = null, onClose = null, timer = 0;

  function close() {
    if (!frame) return;
    clearTimeout(timer);
    frame.remove();
    frame = null;
    api.active = false;
    window.focus();              // キー操作を楽屋に返す
    const cb = onClose;
    onClose = null;
    if (cb) cb();
  }

  addEventListener('message', e => {
    if (!frame || e.source !== frame.contentWindow || e.origin !== location.origin) return;
    const t = e.data && e.data.type;
    if (t === 'kodogu-ready') { clearTimeout(timer); frame.focus(); }
    if (t === 'kodogu-quit') close();
  });

  const api = {
    active: false,
    start(cb) {
      if (frame) return;
      onClose = cb;
      api.active = true;
      frame = document.createElement('iframe');
      frame.src = 'kodogu/?in=backstage';
      frame.title = '銀幕一座の開運小道具ゲーム';
      frame.allow = 'autoplay';
      frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;z-index:90;background:#8d000c';
      document.body.appendChild(frame);
      timer = setTimeout(close, 15000);   // 読み込めないまま閉じ込めない
    },
  };
  return api;
})();
