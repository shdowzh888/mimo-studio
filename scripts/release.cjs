// Release script — 构建所有平台安装包并输出到 release/ 目录
// Usage: node scripts/release.cjs [version] [platform]
//
// 步骤：
// 1. 打包 @opencode/sdk 单文件 bundle（opencode-dist/sdk.mjs）
// 2. 构建前端
// 3. 清理旧的 release
// 4. 打包平台安装包
// 5. 生成校验和

const { execSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const version = process.argv[2] || process.env.npm_package_version || '1.0.0'
const releaseDir = path.join(__dirname, '..', 'release')

console.log(`\n🚀 暇客 Release v${version}\n`)

// 0. 打包 @opencode/sdk 单文件 bundle —— 宿主从 opencode-dist/sdk.mjs 加载，缺它应用起不来
console.log('[0/5] Bundling @opencode/sdk...')
execSync('node scripts/build-sdk-bundle.cjs', { stdio: 'inherit', cwd: path.join(__dirname, '..') })

// 1. 构建前端
console.log('[1/5] Building frontend...')
execSync('npx vite build', { stdio: 'inherit', cwd: path.join(__dirname, '..') })

// 2. 清理旧的 release
console.log('[2/5] Cleaning old release...')
if (fs.existsSync(releaseDir)) {
  fs.rmSync(releaseDir, { recursive: true, force: true })
}

// 3. 构建平台安装包（发布走 CI，本地构建一律 --publish never）
const platform = process.argv[3] || process.platform
console.log(`[3/5] Building for ${platform}...`)

const buildCmd = platform === 'win32' ? 'electron-builder --win --publish never'
  : platform === 'darwin' ? 'electron-builder --mac --publish never'
  : 'electron-builder --linux --publish never'

execSync(`npx ${buildCmd}`, { stdio: 'inherit', cwd: path.join(__dirname, '..') })

// 4. 生成校验和
console.log('[4/5] Generating checksums...')
const checksums = []
if (fs.existsSync(releaseDir)) {
  const crypto = require('crypto')
  function walk(dirFile) {
    const files = fs.readdirSync(dirFile)
    for (const f of files) {
      const fp = path.join(dirFile, f)
      if (fs.statSync(fp).isDirectory()) { walk(fp); continue }
      if (f.endsWith('.blockmap') || f.endsWith('.yml')) continue
      const hash = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex')
      checksums.push(`${hash}  ${f}`)
    }
  }
  walk(releaseDir)
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS'), checksums.join('\n') + '\n')
}

console.log('\n✅ Release complete!')
console.log(`   Output: ${releaseDir}`)
if (checksums.length > 0) {
  console.log('   Files:')
  checksums.forEach(c => console.log(`     ${c}`))
}

