async function openSettings() {
  await magpie.ready
  const options = await magpie.options.get()
  const port = Number(options?.port || 34592)
  const url = new URL(magpie.service || 'http://127.0.0.1:' + port + '/')
  url.searchParams.set('theme', magpie.theme.dark ? 'dark' : 'light')
  location.replace(url.href)
}
openSettings().catch(() => { document.querySelector('#state').textContent = '配置页连接失败，请重新打开插件。' })
