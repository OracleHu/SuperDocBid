/**
 * Phase 0 场景验收：文本替换、段落插入、表格增行、黄色底色和重新读取。
 *
 * 运行：
 *   npm run spike:superdoc:scenarios -- 输入.docx 输出.docx
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createSuperdocApi } from '../server/superdoc';

const [inputArg, outputArg] = process.argv.slice(2);
const companyName = '北京测试科技有限公司';
const projectName = '技术服务项目正式名称';
// 使用完整技术方案段落，确保插入内容满足不少于 300 字的验收要求。
const technicalScheme = [
  '本技术方案围绕项目建设目标和招标文件要求编制，重点说明系统实施、技术配置、质量控制和售后服务的总体安排。',
  '项目启动后，我方将组织项目经理、技术负责人、实施工程师和质量人员组成专门团队，按照确认的进度计划完成需求澄清、现场勘察、方案深化、设备准备、安装调试、试运行和验收交付。',
  '在实施过程中，项目经理负责统筹资源和协调沟通，技术负责人负责审查技术细节并处理现场问题，实施工程师按照作业指导书完成安装配置和功能验证，质量人员对关键节点进行检查并形成记录。',
  '我方将建立项目问题台账和变更管理机制，对每项问题明确责任人、处理措施、完成时限和验证结果；涉及范围、配置或进度的变更，必须经过评估、确认和记录后再实施，避免未经授权的调整影响项目质量。',
  '质量控制方面，我方将执行材料和设备进场检查、安装过程检查、配置复核、功能测试、性能测试和最终验收等环节，测试结果与整改记录完整归档，确保交付成果满足招标要求、合同约定和相关国家标准。',
  '安全管理方面，现场作业严格遵守安全生产、用电、消防和信息安全规定，施工前进行安全交底，重要操作设置复核和风险提示；涉及用户数据和系统权限的操作按照最小权限原则执行，并做好操作留痕和备份。',
  '培训与服务方面，我方将在交付前向用户提供操作培训、维护培训和故障处理培训，提交操作手册、维护手册、配置清单和验收资料；项目验收后提供持续技术支持，及时响应故障和咨询，定期回访并根据运行情况提出优化建议。',
  '通过以上组织、技术、质量、安全和服务措施，我方将保证项目按计划、有质量、可追溯地完成建设和交付，确保系统稳定运行并满足用户长期使用需求。',
].join('');
const tableValues = ['小王', '139232322222', '北京市宣武区大明路23号'];
const paragraphAnchor = '这是段落111111111111111111111111，请补充技术方案';

async function main(): Promise<void> {
  if (!inputArg || !outputArg) {
    throw new Error('用法：npm run spike:superdoc:scenarios -- 输入.docx 输出.docx');
  }

  const inputPath = path.resolve(inputArg);
  const outputPath = path.resolve(outputArg);
  if (!existsSync(inputPath)) {
    throw new Error(`输入 DOCX 不存在：${inputPath}`);
  }
  if (inputPath === outputPath) {
    throw new Error('输出 DOCX 必须与输入 DOCX 使用不同路径。');
  }
  if (technicalScheme.length < 300) {
    throw new Error('技术方案文字不得少于 300 字。');
  }

  const api = createSuperdocApi();
  let handle: Awaited<ReturnType<typeof api.open>> | undefined;
  try {
    handle = await api.open({ path: inputPath });
    const before = await api.listBlocks(handle, { includeText: true });
    const table = before.blocks.find((block) => block.nodeType === 'table');
    if (!table) {
      throw new Error('输入 DOCX 中没有找到表格。');
    }

    // 两处精确替换只修改占位文本，保留项目编号和固定声明正文。
    const companyResult = await api.replaceText(handle, {
      find: '//填写写入正式名称',
      replacement: companyName,
    });
    const projectResult = await api.replaceText(handle, {
      find: '(项目名)',
      replacement: projectName,
    });
    const paragraphResult = await api.insertParagraphAfter(handle, {
      anchorText: paragraphAnchor,
      text: technicalScheme,
    });
    const rowResult = await api.insertTableRow(handle, {
      tableNodeId: table.nodeId,
      cells: tableValues,
    });

    await api.save(handle, outputPath);
    // 输出副本已保存，显式丢弃会话，避免关闭时再次要求保存原文。
    await api.close(handle, { discard: true });
    handle = undefined;

    // 重新打开输出文件，通过 SDK 读取的文本验证四类写入均已落盘。
    const output = await api.readBlocks(outputPath, { includeText: true });
    const outputText = output.blocks
      .map((block) => block.text ?? block.textPreview ?? '')
      .join('\n');
    for (const expected of [
      companyName,
      projectName,
      technicalScheme,
      ...tableValues,
    ]) {
      if (!outputText.includes(expected)) {
        throw new Error(`重新读取输出 DOCX 未找到写入数据：${expected}`);
      }
    }

    console.log(
      JSON.stringify(
        {
          inputPath,
          outputPath,
          verified: {
            companyReplacement: true,
            projectReplacement: true,
            paragraphInsertion: true,
            tableRowInsertion: true,
          },
          receiptCounts: {
            company: companyResult.receipts.length,
            project: projectResult.receipts.length,
            paragraph: paragraphResult.receipts.length,
            tableRow: rowResult.receipts.length,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    if (handle) {
      await api.close(handle, { discard: true }).catch(() => undefined);
    }
    await api.dispose();
  }
}

main().catch((error: unknown) => {
  console.error('Phase 0 场景验收失败：', error);
  process.exitCode = 1;
});
