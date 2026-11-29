// 暇客图标生成：rose 渐变圆角方 + 「暇」字 + 右上对话点缀
const sharp = require('sharp')
const fs = require('fs')

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">
  <defs>
    <linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#FB7185"/>
      <stop offset="100%" stop-color="#F43F5E"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#g)"/>
  <text x="256" y="262" font-family="Microsoft YaHei" font-size="252" font-weight="700" fill="#FFFFFF" text-anchor="middle" dominant-baseline="central">暇</text>
  <circle cx="404" cy="108" r="34" fill="#FFFFFF" opacity="0.92"/>
</svg>`

;(async () => {
  const png = await sharp(Buffer.from(svg)).png().toBuffer()
  fs.writeFileSync('build/icon.png', png)
  console.log('icon.png:', fs.statSync('build/icon.png').size, 'bytes')
  const pngToIco = require('png-to-ico').default ?? require('png-to-ico')
  // ico 用 256x256 版本（ico 内嵌多尺寸）
  const small = await sharp(png).resize(256, 256).png().toBuffer()
  const ico = await pngToIco(small)
  fs.writeFileSync('build/icon.ico', ico)
  console.log('icon.ico:', fs.statSync('build/icon.ico').size, 'bytes')
})().catch(e => { console.error('FAIL:', e.message); process.exit(1) })
