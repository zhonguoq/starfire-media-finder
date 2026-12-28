# Starfire Media Finder — Plugin Bundle Development Repository

> **重要定位**：本仓库是 **Starfire Media Finder 插件包的研发工作区**，而非日常使用该插件的工作区。
> - 本仓库的 `.agents/plugins.json` 仅加载可复用的证据驱动开发审查套件 [kits/evidence-dev-kit](kits/evidence-dev-kit/README.md)，**不会**加载搜影插件本体。
> - 可独立分发、随处安装/卸载的插件包产出位于 [plugins/starfire-media-finder](plugins/starfire-media-finder/README.md)。

## 零重启开发者模式（新 CLI 终端实时热重载）

在日常开发调试时，只需开两个终端，修改代码后 **无需重启 `agy` CLI 或重新 `/mcp`**，保存后约 `30ms` 内即可在下一次对话中生效：

```bash
# 终端 1（本开发仓库）：启动 esbuild 增量监听 + 实时开发沙盒同步
npm run dev

# 终端 2（全新终端）：在独立热重载沙盒工作区中启动常驻 agy CLI（免重启）
npm run dev:agy

# 或在任意新终端做零 LLM 延迟的毫秒级直调验证：
npm run dev:try -- search "沙丘2 2024 4K 双语"
npm run dev:try -- resolve "葬送的芙莉莲"
npm run dev:try -- status
npm run dev:try -- card "沙丘2 2024 4K"
```

- **MCP 工具 / MCP App 卡片热重载**：终端 2 中的 `agy` 通过 [scripts/dev-mcp-proxy.mjs](scripts/dev-mcp-proxy.mjs) 维持单条持久 `stdio` 连接；每次保存 `src/**` 后代理无缝重启底层 Worker、自动重放 `initialize` 握手并推送 `notifications/tools/list_changed`；若编译报错则直接提示错误信息且不掉线。
- **Hooks / Skills / Rules 实时生效**：开发沙盒自动同步真实文件（零软链接）到独立 `consumer-workspace/dev-plugins/starfire-media-finder/`，修改后下一次工具调用或 `/media-find` 立即生效。

## 内置按需 PanSou CLI（免 Docker 开箱即用）

未配置 `PANSOU_BASE_URL` 时，插件默认使用内置按需托管的 PanSou CLI（`plugins/starfire-media-finder/scripts/pansou-cli.mjs`）：
- 首次搜索自动从本仓库公开发布的 `pansou-bin-latest` 下载对应平台二进制（`darwin-arm64` / `darwin-x64` / `linux-x64` / `linux-arm64` / `win32-x64`）并执行 **SHA-256 双重校验**。
- 仅监听 `127.0.0.1` 随机端口、子进程环境变量最小化隔离（绝不透传任何网盘/API 密钥）、自动继承系统代理，并在空闲 `90s`（或 CLI `--oneshot`）后自动退出。
- 可独立作为命令行工具调用：

```bash
npm run pansou -- status
npm run pansou -- doctor
npm run pansou -- search "沙丘2" --json
npm run pansou -- update
```

## 一键全量验证（含独立目录沙盒安装/测试/卸载）

```bash
npm install
npm run verify
```

`npm run verify` 顺序执行：
1. `npm run typecheck`（`tsc --noEmit`）
2. `npm run lint`（`eslint src tests scripts`）
3. `npm run build`（编译 `dist/` 并用 `esbuild` 构建无 `node_modules` 依赖的自包含插件脚本）
4. `npm test`（单元测试、契约测试、Hook 测试、Dev-Kit 状态机测试与 MCP 协议集成测试）
5. `agy plugin validate plugins/starfire-media-finder --strict`（严格校验业务插件）
6. `agy plugin validate kits/evidence-dev-kit --strict`（严格校验可复用开发套件）
7. `node scripts/sandbox-e2e.mjs`（在全新临时隔离目录与独立 `HOME` 沙盒中执行真实 `agy plugin install` → 删除源目录 → 独立消费目录运行 MCP/CLI/Hooks → `disable`/`enable` → `uninstall` 全生命周期验收）

## 打包 `.zip` 与 GitHub 随处安装

```bash
# 生成并严格校验发布包 dist-release/*.zip
npm run pack:plugin

# 通过 GitHub 仓库子目录随处安装（无需 npm install）
agy plugin install https://github.com/zhonguoq/starfire-media-finder/tree/main/plugins/starfire-media-finder

# 随时开关与卸载
agy plugin disable starfire-media-finder
agy plugin enable starfire-media-finder
agy plugin uninstall starfire-media-finder
```

## 在新插件开发仓库中复用本开发审查模式

`kits/evidence-dev-kit` 已拆分为独立开源仓库（通过 Git Submodule 引入）：[`zhonguoq/evidence-dev-kit`](https://github.com/zhonguoq/evidence-dev-kit)。

```bash
# 拉取本仓库时一并初始化 dev kit submodule
git clone --recurse-submodules https://github.com/zhonguoq/starfire-media-finder.git
# 或在已有本地仓库中补拉 submodule：
git submodule update --init --recursive

# 在任意新插件开发仓库中复用该开发审查与零重启热重载套件
node kits/evidence-dev-kit/scripts/bootstrap-dev-repo.mjs /path/to/your-new-plugin-repo
```

更多细节请参阅：
- 分发、沙盒测试与复用指南：[docs/DISTRIBUTION.md](docs/DISTRIBUTION.md)
- 规格与架构决策：[docs/SPEC.md](docs/SPEC.md)
- 需求追溯矩阵（RTM）：[docs/RTM.md](docs/RTM.md)
