import { KEYPOINT_NAMES } from '../core/projection.ts';

export const KEYPOINT_DESCRIPTION =
  '卫星三维包围盒的中心点和 8 个角点投影到图像上，形成 9 个关键点标注。结合相机内参，可用 PnP 算法估计卫星的 6DoF 位姿。';

const labels: Record<typeof KEYPOINT_NAMES[number], string> = {
  centroid: '中心点',
  obb_lbn: '左下近',
  obb_rbn: '右下近',
  obb_ltn: '左上近',
  obb_rtn: '右上近',
  obb_lbf: '左下远',
  obb_rbf: '右下远',
  obb_ltf: '左上远',
  obb_rtf: '右上远',
};

export const KEYPOINT_LEGEND = KEYPOINT_NAMES.map(name => ({ name, label: labels[name] }));
