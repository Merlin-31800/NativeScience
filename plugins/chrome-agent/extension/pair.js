const tokenInput = document.querySelector('#token')
const status = document.querySelector('#status')
const pair = document.querySelector('#pair')

async function request(message) {
  try {
    const result = await chrome.runtime.sendMessage(message)
    status.textContent = result.message
  } catch (error) {
    status.textContent = error.message
  }
}

pair.addEventListener('click', async () => {
  pair.disabled = true
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    const token = tokenInput.value.trim()
    tokenInput.value = ''
    await request({ action: 'pair', tabId: tab?.id, token })
  } finally {
    pair.disabled = false
  }
})
document.querySelector('#disconnect').addEventListener('click', () => request({ action: 'disconnect' }))
void request({ action: 'status' })
