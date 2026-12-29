/**
 * Project Mike Ross — One-Time Microphone Permission Helper (Phase 4, Safeguard #4)
 *
 * Chrome suppresses native microphone permission prompts inside transient extension
 * popups. Opening this extension tab once lets the user grant `chrome-extension://<id>`
 * microphone access cleanly, immediately stopping all MediaStream tracks so zero
 * audio is ever recorded or stored here.
 */

const allowBtn = document.getElementById('allow-mic-btn');
const closeBtn = document.getElementById('close-tab-btn');
const headingEl = document.getElementById('perm-heading');
const copyEl = document.getElementById('perm-copy');
const statusEl = document.getElementById('perm-status');

function showStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('is-error', isError);
  statusEl.hidden = false;
}

allowBtn.addEventListener('click', async () => {
  allowBtn.disabled = true;
  allowBtn.textContent = 'Waiting for Chrome prompt...';
  statusEl.hidden = true;

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // Immediately release the microphone hardware — zero audio recorded or persisted.
    stream.getTracks().forEach((track) => track.stop());

    headingEl.textContent = 'Microphone Enabled';
    copyEl.textContent =
      'You are all set. Click the Mike Ross tie icon in your toolbar anytime to dictate a reminder.';
    showStatus('Microphone permission granted.');
    allowBtn.hidden = true;
    closeBtn.hidden = false;
    closeBtn.focus();
  } catch (error) {
    allowBtn.disabled = false;
    allowBtn.textContent = 'Try Again';

    if (error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError') {
      showStatus('No microphone was detected on this computer.', true);
    } else {
      showStatus(
        'Microphone access was blocked. Allow Microphone via the lock/tune icon in the address bar, then try again.',
        true
      );
    }
  }
});

closeBtn.addEventListener('click', () => {
  window.close();
});
