# 聊然陌陌

面向陌陌的 Windows 聊天辅助工作台。安装后直接使用，无需产品激活码。

**作者 QQ：230154231。** 启动时会显示联系方式，也可从主界面右上角打开并复制 QQ 号。

## 安装使用

1. 到 [GitHub Releases](https://github.com/TTTAAXXTTT/Momo-Liaoran/releases) 下载 Windows x64 安装包。
2. 使用 AI 回复时，在「AI 设置」填自己的服务地址、模型和 API Key。点「测试连接」，授权远程模型处理对话后点「保存模型」。
3. 使用安卓功能时，连接已开启 USB 调试并允许这台电脑的实体手机。登录陌陌后，在「安卓自动会话」刷新设备。

## 功能

- 导入聊天记录或识别截图，按对象保存历史，生成并审核回复。
- 从陌陌消息页检索原会话，查看记录并继续回复。可监控所有会话，也可按昵称指定会话。
- 从陌陌首页读取和刷新附近的人，核对目标后发送招呼。自动操作可设置发送上限和时长。

聊天记录和 API Key 仍由 Windows 加密保存。项目安装包没有预置 API Key。该版本有独立的安装标识和用户数据目录，可与原版并存。

## 从源码构建

需要 Windows x64、Node.js 24+ 和 Python 3.14 x64。

```powershell
npm ci
.\scripts\prepare-android-runtime.ps1
npm test
npm run test:ui
npm run dist
```

安装包位于 `dist`。安卓桥接测试可运行 `npm run test:android:bridge`。
