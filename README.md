# OrbitalLens Studio V1.0.1 — 空间目标视觉与姿态训练集合成工坊

## V1.0.1 采集与导出说明

- 正样本的投影宽、高必须各达到 1 像素，可见前景至少有 4 个像素。手动拍摄不满足条件时会提示调整参数。批量采集跳过无效帧，保留原轨迹时序，按有效正样本数计算配套负样本数。实际张数可能少于计划值。
- 正式采集使用全量顶点求旋转框。目标被裁切或旋转矩形无法完整落入画面时，改用覆盖画面内投影范围的轴对齐矩形。预览与批量轨迹使用同一四元数插值结果，自动旋转在预览和拖动时间轴时关闭。
- 简洁和多任务导出都生成 `train.txt` 与 `val.txt`。程序按类别对干净图像的 SHA-256 分组，重复原图始终进入同一集合。每类至少保留一个训练组，实际比例会受重复样本、取整和类别规模影响。验证集为空时，请增加不同画面并重新导出。切勿将训练集用作验证集。
- 简洁导出的 `sample_manifest.json` 保存样本编号、文件摘要与分档噪声种子。请在同一工作会话内向原简洁目录增量写入。重排或删除样本后保留原文件名。旧数据集没有清单、增加新样本或原始文件发生变化时，请先完整导出至新目录。增量操作会跳过相同文件并拒绝覆盖内容不同的同名噪声图。

遵循 Google Chrome `modern-web-guidance` 与 Material 3 / Open Props 极简设计体系重构，专为空间非合作目标视觉感知打造的纯前端硬件加速数据集合成平台。单次采集同步输出 **YOLO11 目标检测 (Detect)**、**旋转框检测 (YOLO-OBB)**、**凹多边形实例分割 (YOLO-Seg & Mask)**、**9 关键点三维姿态估计 (YOLO-Pose)** 与 **SPEED+ 标准相机系 6-DoF 位姿真值 (OpenCV Pinhole)**。

---

## 一、核心技术架构与算法亮点

### 1. 五合一亚像素几何真值解算 (`src/core/projection.ts`)
- **2D 紧致水平框 (`YOLO-Detect`)**：遍历全量三维网格顶点经相机 MVP 矩阵精确投影，毫秒级输出无留白紧致水平包围盒。
- **2D 最小面积旋转包围盒 (`YOLO-OBB`)**：采用 **Akl-Toussaint 八极值内点剔除 + Andrew 单调链凸包 + 旋转卡尺 (Rotating Calipers)** 算法，针对细长倾斜太阳翼与天线贴合旋转框，平均减少 **18%~55%** 背景噪声像素。
- **凹轮廓实例分割多边形 (`YOLO-Seg` & `MS-COCO`)**：基于 WebGL 渲染 Alpha 通道执行 **1 像素间隙桥接 Moore 邻域边界追踪 + Ramer-Douglas-Peucker (RDP) 简化**，精确包络细长天线与双侧太阳帆板凹陷轮廓。
- **OpenCV / SPEED+ 相机系 6-DoF 位姿对齐**：严格将姿态四元数 $q_{xyzw}$ 与平移向量 $r_{\text{cam}}$ 转换至标准右-下-前 ($+X$ 右, $+Y$ 下, $+Z$ 光轴向前) 相机坐标系，即使在大角度偏心平移构图下，重投影误差仍严格 $< 0.01\text{ px}$。

### 2. 消除 Sim-to-Real 域鸿沟与中心过拟合 (`src/core/prng.ts` & `src/core/spaceBackdrop.ts`)
- **二维低差异序列全画幅防偏心采样**：采用 **Cranley-Patterson 随机旋转 Halton (Base-2, Base-3)** 序列结合三维旋转包围盒 8 顶点精确视锥包络，确保目标质心均匀铺满传感器 $4\times 4$ 网格（边缘与四角高召回率），支持可控边缘截断增强。
- **四域真实太空背景与光学杂散光**：
  1. `starfield`：NASA Goddard SVS / Gaia DR2 真实银河尘埃带与恒星星图（支持防黑边确定性随机旋转/缩放/平移裁剪）；
  2. `earth_limb`：NASA ISS 太平洋湛蓝瑞利散射大气弧线与海面反光；
  3. `earth_nadir`：NASA ISS 低轨天底卡门涡街云系与海洋层积云（消除“黑底亮斑”捷径过拟合）；
  4. `black`：纯净深空暗室背景（`#000000`）；
  - 叠加太阳离轴 **Veiling Glare 杂散光晕 + 光圈鬼影环**、方向性相对运动拖尾模糊 (Motion Blur)、高斯光学点扩散函数 (PSF) 以及 **Poisson 光子散粒噪声 + 读出高斯噪声 + CMOS 热噪点**。
- **抗误检纯背景负样本自动配比 (`negativeRatio`)**：按比例自动合成含地球云海、大气弧光与镜头眩光的纯背景图像（自动生成符合 Ultralytics YOLO 规范的 0 字节空 `.txt` 标签与 MS-COCO 无标注图像记录），显著抑制实拍视频中的云层与亮星误检。

### 3. 双相机内参模式与零拷贝流式导出 (`src/core/exporter.ts`)
- **双光学模型**：支持 `自适应标定 (Auto-Fit)`（适合多尺寸卫星检测）与 `固定物理镜头 (Physical Fixed f / Sensor)`（全数据集锁定恒定相机内参矩阵 $K$，满足 PnP / SPEED+ 单目绝对测距需求）。
- **零拷贝分块 ZIP 流式打包**：采用 `BlobParts` 零拷贝分块构建器 (`buildZipBlob`) 与 Chromium `File System Access API` 本地目录直写，支持单次导出数千张高分辨率图像而不触发浏览器连续内存上限。

---

## 二、导出目录结构与一键 YOLO11 训练指南

选择「五合一多任务」后，ZIP 包含以下目录与脚本。

```text
OrbitalLens_Dataset/
├── train.txt                     # 训练图像相对路径
├── val.txt                       # 独立验证图像相对路径
├── data.yaml                     # YOLO 目标检测配置
├── data_obb.yaml                 # YOLO-OBB 旋转框配置
├── data_seg.yaml                 # YOLO-Seg 实例分割配置
├── data_pose.yaml                # YOLO-Pose 9关键点配置 (质心 + 3D OBB 8角点)
├── classes.txt                   # 类别名称索引表
├── images/{train,val}/           # 分层抽样划分后的合成训练图像
├── masks/{train,val}/            # 像素级二值分割掩码 PNG
├── labels/{train,val}/           # 默认激活的 YOLO-Detect 标签 (负样本为空 .txt)
├── labels_obb/{train,val}/       # YOLO-OBB 8参数归一化角点标签
├── labels_seg/{train,val}/       # YOLO-Seg 归一化多边形轮廓标签
├── labels_pose/{train,val}/      # YOLO-Pose 9关键点可见性标签
├── annotations/
│   ├── instances_train.json      # MS-COCO 标准检测/分割/关键点标注
│   ├── instances_val.json
│   └── poses_6dof.json           # SPEED+ 兼容相机系 6-DoF 四元数、平移与内参 K
└── scripts/
    ├── train_yolo.py             # 四任务一键切换训练启动器
    └── visualize_gt.py           # OpenCV 真值可视化校验九宫格生成脚本
```

### 一行命令启动训练（自动备份并挂载对应任务标签集）

```bash
pip install ultralytics opencv-python

# 1. 标准水平框目标检测
python scripts/train_yolo.py --task detect --model yolo11n.pt --epochs 100

# 2. 紧凑旋转包围盒检测 (推荐：大幅降低太阳翼斜置背景干扰)
python scripts/train_yolo.py --task obb --model yolo11n-obb.pt --epochs 100

# 3. 像素级多边形实例分割
python scripts/train_yolo.py --task segment --model yolo11n-seg.pt --epochs 100

# 4. 9 关键点三维姿态包络估计
python scripts/train_yolo.py --task pose --model yolo11n-pose.pt --epochs 120
```

---

## 三、本地开发、测试与构建

依赖就绪后，在 Windows 中双击 `Start-OrbitalLens.cmd` 启动开发服务并打开浏览器。关闭命令窗口会停止服务。首次安装请运行 `npm install`。使用支持直接运行 TypeScript 的 Node.js 版本运行测试。

```bash
npm run dev      # 启动本地工作站 (http://127.0.0.1:5180)
npm test         # 运行几何投影、姿态、样本划分、噪声与导出等回归测试
npm run build    # TypeScript 严格类型检查 + Vite 生产打包 (含独立 Web Worker 构建)
```
