# 在 WSL 中执行脚本（Windows）

状态：现行 · 更新：2026-12-13

范围：Windows 上的 Agent shell（PowerShell / Git Bash）与 `wsl.exe` 的互操作

相关代码：`src/agent-host/shell-tool-description.ts`、`src/agent-host/toolchain-powershell.ts`、`src/main/toolchains/discovery-registry.ts`

Windows 上 Pi 的 Agent shell 只有 **PowerShell** 和 **Git Bash** 两种，没有 WSL 执行通道。需要 Linux 工具链（Python 依赖、CUDA、Linux-only 命令）时，`wsl.exe` 是唯一的桥。它让命令多经过一层 shell，主要坑是**引号**和**路径**。下面的写法可以直接复制。

## 1. 先确认环境

```powershell
wsl.exe -l -q                      # 列出已安装发行版
wsl.exe -d Ubuntu -e bash -lc 'uname -a; python3 --version'
```

有多个发行版时，先看 `wsl.exe -l -v` 里的 `*` 默认项；不是默认发行版就加 `-d Ubuntu`。`wsl.exe -l` 的输出是 UTF-16LE，Agent 捕获时可能显示成字符间带空格，这不影响 `-e` 执行。

## 2. 路径对照

| Windows / 文件工具 | WSL |
| --- | --- |
| `D:\work\LightNav` | `/mnt/d/work/LightNav` |
| `\\wsl.localhost\Ubuntu\home\zheng\LightNav` | `/home/zheng/LightNav` |
| `\\wsl.localhost\Ubuntu\tmp` | `/tmp` |

`read` / `write` / `edit` 走 Windows 文件 API，可以直接读写 `\\wsl.localhost\<发行版>\...`；`wsl.exe -e` 后面必须用 Linux 路径。先想清楚脚本放在哪一边，再决定用哪种路径。

## 3. 推荐写法：写脚本，用 `-e` 直接执行

`wsl.exe -e` 不经过 shell，参数按 argv 原样传给 Linux 程序，因此**没有嵌套引号问题**。代价是 `cd`、管道、通配符这类 shell 语法不能用；需要它们时写进脚本。

### 3.1 工程在 Windows 盘

```powershell
# 用 write 工具写 D:\work\LightNav\scripts\analyze.py
wsl.exe --cd /mnt/d/work/LightNav -e python3 scripts/analyze.py
```

`--cd` 让相对路径落在工程根目录。路径里有空格时用双引号包住 `--cd` 的值即可；命令部分仍然没有嵌套引号。

### 3.2 工程在 WSL 里

```powershell
# 用 write 工具写 \\wsl.localhost\Ubuntu\home\zheng\LightNav\scripts\analyze.py
wsl.exe --cd /home/zheng/LightNav -e python3 scripts/analyze.py
```

### 3.3 必须内联时（不推荐）

把脚本转成 base64（纯 ASCII），绕开所有引号层：

```powershell
# 假设 /tmp/config.json 已在 WSL 里准备好
$code = @'
import json
from pathlib import Path
print(json.loads(Path("/tmp/config.json").read_text())["hidden_size"])
'@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($code))
wsl.exe -e bash -lc "echo $b64 | base64 -d | python3"
```

`$b64` 只含 `A-Za-z0-9+/=`，不会被 PowerShell 或 bash 重新解释。仍然不推荐把长脚本塞进命令；超过几十行就落盘。

## 4. 不要这样写

```powershell
# PowerShell 5.1：内嵌双引号在传给 wsl.exe 时被丢掉，
# bash 实际收到 python3 -c print(1+1)，报 syntax error
wsl.exe -e bash -lc 'python3 -c "print(1+1)"'

# --% 也不解决：单引号会被原样带进 Linux，反而多一层解析
wsl.exe --% -e bash -lc 'echo "a b"'
```

原因：Windows PowerShell 5.1 会重建原生命令的命令行，不转义参数里的双引号；PowerShell 7.3+ 默认的标准传参才不会丢。Pi 的工具链优先选择 `pwsh.exe`，但只有安装了 PowerShell 7 才会生效。可以用下面的命令确认当前实际用的是哪个版本：

```powershell
$PSVersionTable.PSVersion
```

如果仍是 5.1，先安装 PowerShell 7（MSI 或 Store 版均可），再重启 Pi。Store/MSIX 版走 `%LOCALAPPDATA%\Microsoft\WindowsApps` 的 App Execution Alias，较新的 Pi 已能发现。

## 5. 用 Git Bash 作为 Agent shell

Git Bash 传给 `wsl.exe` 的 argv 是精确的，不走 PS 5.1 的引号重建；但 MSYS 会把看起来像路径的参数改写成 Windows 路径。例如：

```bash
wsl.exe -e python3 -c "import sys; print(sys.argv[1])" /mnt/d/work
# 实际输出 C:/Program Files/Git/mnt/d/work
```

需要保留 Linux 路径时加 `MSYS_NO_PATHCONV=1`：

```bash
MSYS_NO_PATHCONV=1 wsl.exe -e python3 -c "import sys; print(sys.argv[1])" /mnt/d/work
# /mnt/d/work
```

Agent shell 是每个会话的选择：切换只影响新会话，已有会话保持原 shell。WSL 密集型项目可以新建会话时选 Bash 并配合 `MSYS_NO_PATHCONV=1`；否则保持 PowerShell，用 §3 的脚本文件写法。

## 6. 长任务

`wsl.exe` 只是 Windows 侧的启动器，不要假设终止它一定会结束 WSL 里的子进程。长时间运行的 Linux 任务建议在 WSL 内自行托管（`tmux`、`nohup`、`systemd --user`），不要依赖工具调用的超时和终止行为。
