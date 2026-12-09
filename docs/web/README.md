# docs/web · Three.js 交互灰盒

- 离线单页：**直接双击 `index.html`** 即可运行（经典脚本，`file://` 可用，无需构建、无需联网、无需服务器）；也可以用 `python3 -m http.server 8781` 后访问 `http://127.0.0.1:8781/`。
- 依赖：`vendor/three.min.js`（r0.160.0 UMD，本地内置）。控制台会打印 UMD 构建的弃用提示，不影响运行。

## 预览

![默认鸟瞰](screenshots/day.png)

| 白天（默认视角） | 夜晚 | 汛期 + 夜晚 |
|---|---|---|
| ![](screenshots/day.png) | ![](screenshots/night.png) | ![](screenshots/flood-night.png) |

跨河大桥：

![跨河大桥](screenshots/bridge.png)

街道人行道与铺装：

![滨河街道](screenshots/street.png)

园区连接路与公园步道：

![连接路](screenshots/paths-campus.png)
![公园步道](screenshots/paths-park.png)

薄雾天气（07:00）：

![薄雾](screenshots/mist.png)
| 园区近景 | 夜间窗光 | |
| ![](screenshots/detail-campus.png) | ![](screenshots/detail-night.png) | |

| 悬停/选中反馈（面板锚定） | Bloom 夜景 |
|---|---|
| ![](screenshots/feedback-panel.png) | ![](screenshots/bloom-night.png) |

## 操作

- 左键拖动旋转，滚轮缩放，右键拖动平移，双击复位。
- 顶栏：时间五档（清晨/正午/黄昏/雨夜/夜晚）+ 0–24 小时连续滑杆、天气四档（晴/多云/小雨/薄雾）、车流、汛期、夜景模式、复位视角。
- 左下：全城鸟瞰 / 河谷 / 园区 / 科创大楼 / 滨河步道 / 观景台六个相机预设。
- 悬停可交互物：青色描边环 + 跟随光标的名称气泡；点击后相机自动按物体包围球构图。
- 点击建筑、路灯、水面控制牌、信息牌或 ★ 锚点 → 面板锚定到物体投影位置，虚线连到锚点；Esc 或 × 关闭。
- URL 深链（可组合）：`?view=CAM-03b`、`?time=night`、`?hour=18.25`、`?weather=drizzle`、`?flood=1`、`?open=OBJ-01`；深链打开物体时相机直接落位（不做补间）。
- 调试：`?hud=1` 显示左下角 FPS / draw calls / 三角形 / 几何与纹理数；`?bloom=0` 关闭后处理（低配或对比用）。

## 文件

| 文件 | 作用 |
|---|---|
| `index.html` | 页面骨架、顶栏 / 面板 / 提示的 DOM |
| `style.css` | 暗色玻璃 UI、响应式 |
| `app.js` | 场景与交互逻辑：地形高度场、道路与桥、水面、建筑与填充体块、路灯、树 / 车、环境预设、相机、拾取、面板、Bloom 后处理、URL 参数 |
| `data.js` | 由 CSV 生成的数据（`window.CITY`：zones / roads / buildings / cameras / markers / nodes） |
| `tools/gen_data.py` | 从 CSV 生成 `data.js` |
| `vendor/three.min.js` | 本地 three r0.160.0 |

## 数据流

```
docs/p0/{zones,roads,buildings,cameras,markers}.csv
docs/interaction-nodes.csv
        │  python3 tools/gen_data.py
        ▼
    data.js  (window.CITY)
```

改坐标或节点参数后重跑生成脚本；`app.js` 不硬编码坐标。`docs/interaction-nodes.csv` 是唯一节点清单，ID 与设计文档一一对应。

## 已实现交互

- 相机：CAM-01 自由漫游（轨道）、CAM-02 三个鸟瞰（正交 / 河谷 / 园区）、CAM-03 三个跳转（科创大楼 / 滨河步道 / 观景台）。
- 反馈：悬停描边与名称气泡、选中环呼吸、面板锚定 + 虚线连接、按物体包围球构图（点击 1.1 s 补间、深链直接落位）。
- 画面：PMREM 环境反射（水面 / 栏杆 / 灯杆）、紧凑阴影相机、水面法线随流速滚动、轻量 Bloom（亮部提亮 + 两遍高斯，半分辨率）、相机附近 3 盏路灯的真实点光、岸边泡沫带与楼底接触阴影（伪 AO，替代 SSAO）；地形细节贴图、石砌驳岸/台阶/抛石、树的风摆与树底阴影、草丛面片。
- 物件：OBJ-01 科创大楼三页签（简介 / 楼层 / 能耗示例）、OBJ-02 路灯开关与亮度、OBJ-03 水位（常态 / 汛期）与流速、OBJ-04 信息牌。
- 环境：ENV-01 时间五档 + 0–24 h 连续时间轴（按小时在预设间平滑插值）、ENV-02 天气四档（含雨与雾）、ENV-03 车流开关。
- 车流：R3/R4 车辆与公交在 R1 路口按信号灯停驶；薄雾天气沿河有低空雾带。
- 连接道路：各分区建筑间有 4.4–6.8 m 弯曲连接路（Catmull-Rom 样条 + 路缘石），公园内有 2.8–3.2 m 蜿蜒步道，路径自动绕开建筑。
- 跨河大桥：双塔双索面斜拉桥（H 型塔、64 根斜拉索、桥面人行道与护栏立柱、桥灯、塔顶航空障碍灯）。
- 街道：R1/R2/R3/R4 两侧有 2.4 m 人行道（铺装砖纹理）与路缘石，路口断开；全部实例化（约 3200 个实例、4 次 draw call）。
- 事件：EVT-01 汛期模拟（水位 +2.4 m、水色变浑、告警提示）、EVT-02 夜景模式（窗光 / 路灯 / 塔冠依次点亮）。
- 体块：命名建筑与填充楼都按真实层高/开间生成窗格（约 3.5 m 层高、3–6 m 开间），填充楼带裙房、屋顶压顶、屋顶设备与角柱，并按分区配色。
- 材质：塔楼/研发/数据中心为玻璃幕墙（金属感 + PMREM 反射），住宅为砖墙，其余按分区与类型区分冷暖配色；天空有日盘/云层，白天云随风漂移、夜间随日光淡出；主干道有白色中央虚线，两侧有行道树列植。
- 街景：低模车辆与公交沿四条主路行驶（车身、座舱、车轮、前后灯带、车底接触阴影），人行道上有行人在道路两侧往返走动；桥头路口有斑马线与红/黄/绿信号灯。

## 限制

- 灰盒级：地形是程序化高度场，建筑是体块；已有程序化水面法线与 PMREM 反射，但没有真实 PBR 贴图、SSAO 与路径化车流。目标是验证交互与信息架构，不是最终视觉；写实版见 `docs/blueprint-outline.md` 的 UE5 分支。
- 后处理为手写 Bloom（约 4 个全屏 pass，1080p 约 +30 MB 显存），不引入 EffectComposer；`?bloom=0` 可退回单 pass。
- 无头截图（CI / 本机验证）：本机 Chrome 146 在 `--virtual-time-budget` 下不推进 `requestAnimationFrame`，截图只能拿到首帧；因此深链用 instant 落位。若要在 CI 验证补间/悬停，需要 CDP 或 Playwright 驱动。
- 无头截图命令：
  ```sh
  google-chrome --headless=new --no-sandbox --use-gl=angle --use-angle=swiftshader \
    --enable-unsafe-swiftshader --virtual-time-budget=16000 \
    --window-size=1600,1000 --screenshot=out.png \
    'file:///绝对路径/docs/web/index.html?time=night'
  ```
