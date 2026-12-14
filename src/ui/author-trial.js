'use strict';

(() => {
  const api = window.liaoran;
  const dialog = document.createElement('dialog');
  dialog.id = 'author-trial-dialog';
  dialog.setAttribute('aria-labelledby', 'author-trial-title');
  dialog.setAttribute('aria-describedby', 'author-trial-message');
  dialog.innerHTML = `
    <div class="author-trial-content">
      <h2 id="author-trial-title" tabindex="-1" autofocus>联系作者</h2>
      <p class="author-contact-info" id="author-trial-message">添加作者 QQ <strong></strong>，免费体验。</p>
    </div>
    <div class="author-trial-footer">
      <p id="author-trial-feedback" role="status"></p>
      <div class="author-trial-actions">
        <button type="button" id="close-author-trial">关闭</button>
        <button type="button" id="copy-author-qq">复制 QQ</button>
      </div>
    </div>`;
  document.body.append(dialog);
  const number = dialog.querySelector('strong');
  const feedback = dialog.querySelector('#author-trial-feedback');
  const open = () => { if (number.textContent && !dialog.open) dialog.showModal(); };
  const author = api.authorTrial().then(({ data }) => {
    if (!data) return;
    number.textContent = data.qq;
    if (data.showOnLaunch) open();
  }).catch(() => {});

  for (const button of document.querySelectorAll('[data-author-trial]')) {
    button.addEventListener('click', () => { void author.then(open); });
  }
  dialog.querySelector('#close-author-trial').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { feedback.textContent = ''; });
  dialog.querySelector('#copy-author-qq').addEventListener('click', async () => {
    try {
      const result = await api.copyAuthorQQ();
      if (result.error) throw new Error(result.error);
      feedback.textContent = 'QQ 已复制';
    } catch { feedback.textContent = '复制失败，请选中号码手动复制。'; }
  });
})();
