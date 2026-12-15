# Git for Windows 隔离构建

这是开发版验证用的 Windows x64 构建。补丁和驱动脚本由仓库维护；压缩包副本、编译器、展开目录、日志和候选工具目录留在仓库外的 `scratch/isolated-git-build-*`。在仓库根运行 `node scripts/development-path.mjs scratch` 查看位置。构建使用已有的离线压缩包，不联网，不改 Git 全局配置或设备 ACL，也不会安装运行版。已被工具清单引用的候选根不可作为普通缓存清理。

把以下三个原始档案放到同一目录。文件名和 SHA-256 在 [构建脚本](../build-isolated-git.mjs) 中固定；SDK 必须是匹配该哈希的 Git for Windows SDK 最小 x64 包，不能直接取更新后的同名包。

| 输入 | 来源 |
| --- | --- |
| `git-sdk-x86_64-minimal.tar.zst` | 本次锁定的 Git for Windows SDK 最小 x64 档案，使用其中的 UCRT64 工具链 |
| `git-source-7bda9d349370004e1aec464249d784d18e58c001.tar.gz` | Git for Windows 源码归档，标签 `v2.56.1.windows.1` 对应的提交 |
| `MinGit-2.56.1-64-bit.zip` | 同版本官方 MinGit x64 发行 ZIP，保留 `cmd/git.exe` 和运行依赖 |

从仓库根运行（需要支持 `zlib.createZstdDecompress()` 的 x64 Node，及 Windows 自带 `tar.exe`）：

```powershell
node scripts/build-isolated-git.mjs <档案目录> 4
.\scripts\test-windows-isolation.ps1 -Mode GitPython -GitRuntimeRoot <脚本输出的 GitRuntimeRoot>
```

构建器把输入复制到新目录并逐一验证，再解包、应用 [AppContainer 兼容补丁](appcontainer.patch) 和从源码编译。应用补丁时隔离外围 Git 仓库，并核对各目标的前后哈希与反向补丁检查。补丁处理子进程已拥有的标准句柄、已打开的当前目录、投影内路径及 Windows 长路径。编好的 `ucrt64/bin/git.exe` 替换同版本副本里的实现，并带上 SDK 的 `libz-1.dll`。构建成功产生保留空目录、文件大小及 SHA-256 的 `build-receipt.json`；构建回执表示本次候选的来源与内容，不能替代原生验收回执，也未承诺两次构建逐字节相同。

原生验收通过后，开发环境可在可信 `CTI_TOOL_RUNTIME_MANIFEST` 中按验收配置声明候选根：`kind` 为 `git`，`entryPoint` 为 `cmd/git.exe`，`pathDirectories` 为 `["cmd", "ucrt64/bin", "usr/bin"]`。该目录尚未裁剪，外部 Git 网络传输和分发包未验收；不应作为默认工具包上线。
