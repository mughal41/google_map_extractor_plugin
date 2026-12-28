const form = document.getElementById('login');
const input = document.getElementById('password');
const problem = document.getElementById('problem');
const submit = form.querySelector('button');

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  submit.disabled = true;
  problem.hidden = true;
  try {
    const response = await fetch('/api/login', { method: 'POST', headers: { 'x-legion': '1', 'content-type': 'application/json' }, body: JSON.stringify({ password: input.value }) });
    if (response.ok) { location.reload(); return; }
    problem.textContent = (await response.json()).error;
  } catch { problem.textContent = 'The General is not answering. Try again in a moment.'; }
  problem.hidden = false;
  submit.disabled = false;
  input.select();
});
