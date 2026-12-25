// 城市反选（地点排除）工具
// 在「设置 → 求职条件」中让用户选择不想去的省份 / 直辖市 / 自治区，
// 或直接输入不想去的城市名；加入任务时按确定性规则跳过（不依赖 AI 判断）。
//
// 匹配策略：BOSS 直聘岗位 location 字段常见形如 "浙江·杭州" 或 "杭州·余杭区"。
// - 命中任一被排除的省份简名（如 "浙江"）即排除；
// - 命中任一被排除的城市名（如 "杭州"）即排除；
// - 选中省份时，同时匹配该省下辖市（即便 location 只显示城市，如 "杭州·余杭区"），
//   因此"选省份"也能可靠排除省内所有城市。
import type { AppConfig } from './types';

// 省级行政区划简名（与 BOSS 直聘 location 字段前缀一致，用于子串匹配）
export const CHINA_PROVINCES = [
  '北京', '上海', '天津', '重庆',
  '河北', '山西', '内蒙古', '辽宁', '吉林', '黑龙江',
  '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南',
  '湖北', '湖南', '广东', '广西', '海南',
  '四川', '贵州', '云南', '西藏', '陕西', '甘肃', '青海', '宁夏', '新疆',
  '台湾', '香港', '澳门',
];

// 省份 → 下辖市（地级市/地区/盟，短名），用于"选省份即排除其全部城市"
export const PROVINCE_CITIES: Record<string, string[]> = {
  北京: ['北京'],
  上海: ['上海'],
  天津: ['天津'],
  重庆: ['重庆'],
  河北: ['石家庄', '唐山', '秦皇岛', '邯郸', '邢台', '保定', '张家口', '承德', '沧州', '廊坊', '衡水'],
  山西: ['太原', '大同', '阳泉', '长治', '晋城', '朔州', '晋中', '运城', '忻州', '临汾', '吕梁'],
  内蒙古: ['呼和浩特', '包头', '乌海', '赤峰', '通辽', '鄂尔多斯', '呼伦贝尔', '巴彦淖尔', '乌兰察布', '兴安盟', '锡林郭勒盟', '阿拉善盟'],
  辽宁: ['沈阳', '大连', '鞍山', '抚顺', '本溪', '丹东', '锦州', '营口', '阜新', '辽阳', '盘锦', '铁岭', '朝阳', '葫芦岛'],
  吉林: ['长春', '吉林', '四平', '辽源', '通化', '白山', '松原', '白城', '延边'],
  黑龙江: ['哈尔滨', '齐齐哈尔', '鸡西', '鹤岗', '双鸭山', '大庆', '伊春', '佳木斯', '七台河', '牡丹江', '黑河', '绥化', '大兴安岭'],
  江苏: ['南京', '无锡', '徐州', '常州', '苏州', '南通', '连云港', '淮安', '盐城', '扬州', '镇江', '泰州', '宿迁'],
  浙江: ['杭州', '宁波', '温州', '嘉兴', '湖州', '绍兴', '金华', '衢州', '舟山', '台州', '丽水'],
  安徽: ['合肥', '芜湖', '蚌埠', '淮南', '马鞍山', '淮北', '铜陵', '安庆', '黄山', '滁州', '阜阳', '宿州', '六安', '亳州', '池州', '宣城'],
  福建: ['福州', '厦门', '莆田', '三明', '泉州', '漳州', '南平', '龙岩', '宁德'],
  江西: ['南昌', '景德镇', '萍乡', '九江', '新余', '鹰潭', '赣州', '吉安', '宜春', '抚州', '上饶'],
  山东: ['济南', '青岛', '淄博', '枣庄', '东营', '烟台', '潍坊', '济宁', '泰安', '威海', '日照', '临沂', '德州', '聊城', '滨州', '菏泽'],
  河南: ['郑州', '开封', '洛阳', '平顶山', '安阳', '鹤壁', '新乡', '焦作', '濮阳', '许昌', '漯河', '三门峡', '南阳', '商丘', '信阳', '周口', '驻马店', '济源'],
  湖北: ['武汉', '黄石', '十堰', '宜昌', '襄阳', '鄂州', '荆门', '孝感', '荆州', '黄冈', '咸宁', '随州', '恩施', '仙桃', '潜江', '天门', '神农架'],
  湖南: ['长沙', '株洲', '湘潭', '衡阳', '邵阳', '岳阳', '常德', '张家界', '益阳', '郴州', '永州', '怀化', '娄底', '湘西'],
  广东: ['广州', '韶关', '深圳', '珠海', '汕头', '佛山', '江门', '湛江', '茂名', '肇庆', '惠州', '梅州', '汕尾', '河源', '阳江', '清远', '东莞', '中山', '潮州', '揭阳', '云浮'],
  广西: ['南宁', '柳州', '桂林', '梧州', '北海', '防城港', '钦州', '贵港', '玉林', '百色', '贺州', '河池', '来宾', '崇左'],
  海南: ['海口', '三亚', '三沙', '儋州'],
  四川: ['成都', '自贡', '攀枝花', '泸州', '德阳', '绵阳', '广元', '遂宁', '内江', '乐山', '南充', '眉山', '宜宾', '广安', '达州', '雅安', '巴中', '资阳', '阿坝', '甘孜', '凉山'],
  贵州: ['贵阳', '六盘水', '遵义', '安顺', '毕节', '铜仁', '黔西南', '黔东南', '黔南'],
  云南: ['昆明', '曲靖', '玉溪', '保山', '昭通', '丽江', '普洱', '临沧', '楚雄', '红河', '文山', '西双版纳', '大理', '德宏', '怒江', '迪庆'],
  西藏: ['拉萨', '日喀则', '昌都', '林芝', '山南', '那曲', '阿里'],
  陕西: ['西安', '铜川', '宝鸡', '咸阳', '渭南', '延安', '汉中', '榆林', '安康', '商洛'],
  甘肃: ['兰州', '嘉峪关', '金昌', '白银', '天水', '武威', '张掖', '平凉', '酒泉', '庆阳', '定西', '陇南', '临夏', '甘南'],
  青海: ['西宁', '海东', '海北', '黄南', '海南', '果洛', '玉树', '海西'],
  宁夏: ['银川', '石嘴山', '吴忠', '固原', '中卫'],
  新疆: ['乌鲁木齐', '克拉玛依', '吐鲁番', '哈密', '昌吉', '博尔塔拉', '巴音郭楞', '阿克苏', '克孜勒苏', '喀什', '和田', '伊犁', '塔城', '阿勒泰', '石河子'],
  台湾: ['台北', '高雄', '台中', '台南', '基隆', '新竹', '嘉义'],
  香港: ['香港'],
  澳门: ['澳门'],
};

/**
 * 判断某岗位 location 是否命中「城市反选」排除规则。
 * - 命中任一被排除的省份（location 含该省简名，或含其下辖市）即排除；
 * - 命中任一被排除的城市（location 含该城市名）即排除。
 * 例：
 *   location="浙江·杭州"，排除省份含"浙江" → 排除；排除城市含"杭州" → 排除；
 *   location="杭州·余杭区"，仅显城市时，选中"浙江"省份（映射到杭州）仍会排除。
 *
 * 跨省同名防歧义（修复真实误杀）：
 *   BOSS 的 location 形如「省·市·区」，故取「·」前段作为归属省判据。
 *   青海下辖「海南藏族自治州」，与「海南省」同名——旧实现里排除青海会把「海南·海口」
 *   一并发掉（反之排除海南省也会把「青海·海南州」发掉）。因此当归属省段本身是另一个
 *   省级名时，不再套用被排除省份的下辖市列表，同名城市一律归省级名更明确的那个。
 * @returns true 表示该岗位应被排除（跳过，不进入投递队列）
 */
export function isLocationExcluded(location: string | undefined | null, config: AppConfig): boolean {
  const loc = String(location || '').trim();
  if (!loc) return false;
  const provinces = config.excludedProvinces || [];
  const cities = config.excludedCities || [];
  // 归属省段：取「·」/「•」/「/」分隔的第一段（无分隔符时即整串）
  const segment = loc.split(/[·•/]/)[0].trim();
  const isProvince = (name: string) => CHINA_PROVINCES.includes(name);
  // 岗位归属被明确标注为「别的省」→ 该省的下辖市名单不参与本次判定
  const belongsToOtherProvince = (excluded: string) => isProvince(segment) && segment !== excluded;

  for (const p of provinces) {
    if (!p) continue;
    if (loc.includes(p)) {
      if (belongsToOtherProvince(p)) continue;
      return true;
    }
    const mapped = PROVINCE_CITIES[p];
    if (mapped && mapped.some((c) => c && loc.includes(c))) {
      if (belongsToOtherProvince(p)) continue;
      return true;
    }
  }

  for (const c of cities) {
    if (!c || !loc.includes(c)) continue;
    // 排除项与被排除城市同为省级名且互不相同时，以岗位明确标注的归属省为准
    if (isProvince(segment) && isProvince(c) && segment !== c) continue;
    return true;
  }

  return false;
}

/**
 * 判断某岗位 location 是否匹配单个城市/省份规则（供按城市设最低月薪等规则复用）。
 * 复用上方「归属省段 + 同名防歧义」口径：
 * - 规则「海南」匹配「海南·海口」，但不匹配「青海·海南州」；
 * - 规则「杭州」或「杭州市」均匹配「浙江·杭州」和「杭州·余杭区」；
 * - 规则「浙江」可匹配仅显示城市的「杭州·余杭区」（前提是归属省段非其他省）。
 */
export function locationMatchesTarget(location: string | undefined | null, target: string | undefined | null): boolean {
  const loc = String(location || '').trim();
  const rawTarget = String(target || '').trim();
  if (!loc || !rawTarget) return false;

  const normTarget = rawTarget.replace(/(?:市|省)$/u, '');
  if (!normTarget) return false;

  const parts = loc.split(/[·•/]/).map((s) => s.trim()).filter(Boolean);
  const segment = (parts[0] || '').replace(/(?:市|省)$/u, '');
  const isProvince = (name: string) => CHINA_PROVINCES.includes(name);
  const belongsToOtherProvince = (candidate: string) => isProvince(segment) && segment !== candidate;

  // 若目标是省份名且岗位明确标注属于另一省份 → 严防跨省同名误命中（如「青海·海南州」≠「海南」）
  if (isProvince(normTarget) && belongsToOtherProvince(normTarget)) return false;

  // 直接段级/子串匹配（若段级本身是其他省，仅允许非省级具体地名在非首段命中，如「海南州」）
  for (const part of parts) {
    const normPart = part.replace(/市$/u, '');
    if (normPart === normTarget) return true;
  }
  if (!isProvince(normTarget) && loc.includes(normTarget)) return true;
  if (isProvince(normTarget) && !belongsToOtherProvince(normTarget)) {
    if (loc.includes(normTarget)) return true;
    const mapped = PROVINCE_CITIES[normTarget];
    if (mapped && mapped.some((c) => c && loc.includes(c))) return true;
  }
  return false;
}
