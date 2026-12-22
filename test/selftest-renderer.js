// Runs inside the Electron window. Exercises the real renderer and its Copy button without a model or account.
(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const code = 'const answer = 42; // keep this exact\nconsole.log(answer);';
  try {
    const thread = document.getElementById('thread');
    document.getElementById('connect').hidden = true;
    document.getElementById('empty').hidden = true;
    document.getElementById('composer').hidden = true;
    document.getElementById('main').classList.remove('is-empty');
    thread.hidden = false;
    thread.innerHTML = `<div class="msg agent"><div class="md"><p>Copy the function, or compare the results.</p>${window.renderMarkdown(`\`\`\`js\n${code}\n\`\`\`\n\n| Check | Result |\n|---|---|\n| Copy | Exact characters |`)}</div></div>`;
    const button = thread.querySelector('[data-copy-code]');
    const coloured = thread.querySelectorAll('.codeblock [class^="hl-"]').length;
    button.click();
    await sleep(400);
    const clipboard = await window.exyle.testClipboard();
    const result = {
      ok: coloured > 3 && clipboard === code && button.textContent === 'Copied' && !!thread.querySelector('.table-wrap'),
      coloured,
      clipboardMatches: clipboard === code,
      button: button.textContent,
      table: !!thread.querySelector('.table-wrap'),
      shots: [{ name: 'desktop-codeblock', wait: 300 }],
    };
    return result;
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
})();
