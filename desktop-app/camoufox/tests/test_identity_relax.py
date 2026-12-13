"""身份校验红线内放宽（_chat_target_error / _identity_matches / _truncated_prefix）——纯离线。

守住的事实：
  · 602 冲突口径不变（两个完整值明确不等才冲突；截断值不参与冲突判定）；
  · 截断前缀 ≥2 字且 expected 以其开头 → 匹配（放宽）；
  · job_detail 弹窗形态 + expected 双空 → 放行（入口即强身份证据）；
  · 聊天页形态（page_url 不含 job_detail）双空 → 仍拒（500 带诊断）；
  · 500 返回体带 identityProbe（读到/期望/页面形态），渲染层据此自查。
  · 「竞争者 PK」类平台通知必须判为系统消息，且不计入 friendCount。
  · BOSS 2026-12 改版后的聊天头部新结构候选必须存在。
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import camoufox_server as srv  # noqa: E402


class IdentityRelaxTests(unittest.TestCase):
    def test_complete_match_passes(self):
        self.assertIsNone(srv._chat_target_error(
            {'recruiterName': '张丽', 'company': '示例科技'}, {'recruiter': '张丽', 'company': '示例科技'}))

    def test_conflict_602_unchanged(self):
        r = srv._chat_target_error({'recruiterName': '张丽'}, {'recruiter': '王芳'})
        self.assertEqual(r.get('code'), 602)

    def test_truncated_prefix_matches(self):
        # 面板宽度不够 → 名字带省略号；前缀 ≥2 字且是 expected 开头 → 放行
        self.assertIsNone(srv._chat_target_error(
            {'recruiterName': '欧阳娜娜子'}, {'recruiter': '欧阳娜…', 'company': ''}))

    def test_truncated_prefix_one_char_rejected(self):
        r = srv._chat_target_error({'recruiterName': '王大明'}, {'recruiter': '王…', 'company': ''})
        self.assertEqual(r.get('code'), 500)

    def test_truncated_prefix_wrong_start_rejected(self):
        r = srv._chat_target_error({'recruiterName': '张丽丽'}, {'recruiter': '李丽…', 'company': ''})
        self.assertEqual(r.get('code'), 500)

    def test_job_detail_modal_empty_expected_passes(self):
        self.assertIsNone(srv._chat_target_error(
            {}, {'recruiter': '', 'company': ''}, page_url='https://www.zhipin.com/job_detail/abc.html'))

    def test_chat_page_empty_expected_still_rejected_with_probe(self):
        r = srv._chat_target_error(
            {}, {'recruiter': '', 'company': ''}, page_url='https://www.zhipin.com/web/geek/chat')
        self.assertEqual(r.get('code'), 500)
        probe = r.get('identityProbe')
        self.assertIn('pageUrl', probe)
        self.assertEqual(probe['pageUrl'], 'https://www.zhipin.com/web/geek/chat')

    def test_probe_carries_read_and_expected(self):
        r = srv._chat_target_error(
            {'recruiterName': '张丽', 'company': '甲公司'},
            {'recruiter': '读不到', 'company': '乙公司'}, page_url='https://www.zhipin.com/web/geek/chat?x=1')
        # 双完整值不等 → 602（conflict 优先于 500，probe 不需要）
        self.assertEqual(r.get('code'), 602)
        r2 = srv._chat_target_error(
            {'recruiterName': '张丽'},
            {'recruiter': '李四…', 'company': ''}, page_url='https://www.zhipin.com/web/geek/chat')
        self.assertEqual(r2.get('code'), 500)
        self.assertEqual(r2['identityProbe']['expectedRecruiter'], '张丽')
        self.assertEqual(r2['identityProbe']['recruiter'], '李四…')


class PkNotificationFilterTests(unittest.TestCase):
    """实证：竞争者 PK 平台通知被当 HR 真实消息 → 首次打招呼被分流成跟聊回复
    → 等外部 Agent → 什么都不发（用户三岗位全命中）。sysRe 必须过滤它。"""

    PK_TEXT = '你与该职位竞争者PK情况共人投递，你超过竞争者优秀竞争者会，建议你查看详细分析'

    def test_pk_notification_is_system(self):
        import re
        import camoufox_server as srv
        # 从源码提取真实 sysRe 模式（守卫与实现同源，不复制第二份）
        src = open(srv.__file__, encoding='utf-8').read()
        pat = re.search(r'const sysRe = /(.+?)/;', src).group(1)
        rx = re.compile(pat)
        self.assertTrue(rx.search(self.PK_TEXT), 'PK 通知必须被判为系统消息')
        # 反例：真人 HR 常见消息不得被误杀
        for real in ['你好，看了你的简历挺匹配的，方便聊聊吗', '我们这个岗位收到很多人投递，你先发个简历吧', '期望薪资多少？']:
            self.assertFalse(rx.search(real), f'真人消息被误杀：{real}')

    def test_count_excludes_system_messages(self):
        """count 只认真实 HR 消息：只有系统通知的会话 count=0（否则被误判'已建立会话'
        走 701 跳过打招呼直接关窗——用户实测窗口开了没输入还标记完成）。"""
        import camoufox_server as srv
        src = open(srv.__file__, encoding='utf-8').read()
        self.assertIn('if (fromHr && !sys) {', src, 'friendCount 必须排除系统消息')
        self.assertNotIn('if (fromHr) {\n                    friendCount', src)


class NewHeaderStructureTests(unittest.TestCase):
    """BOSS 2026-12 改版：聊天头部新结构 top-info-content/user-info/name-content，
    旧候选（chat-header/name-box/chat-title）0 命中 → 身份永远读不到 → 500。
    headers 候选必须含新结构类名（源码锚点守住，防回退）。"""

    def test_headers_include_new_structure(self):
        import camoufox_server as s
        self.assertIn('.top-info-content', s._CHAT_CONTEXT_SCRIPT)
        self.assertIn('.user-info', s._CHAT_CONTEXT_SCRIPT)
        self.assertIn('.name-content', s._CHAT_CONTEXT_SCRIPT)
        # company 新结构兜底：.name-text 的兄弟 span 取法存在
        self.assertIn('companyNewStyle', s._CHAT_CONTEXT_SCRIPT)


if __name__ == '__main__':
    unittest.main()
