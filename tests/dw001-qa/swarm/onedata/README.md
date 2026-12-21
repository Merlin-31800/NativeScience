# 单次论文写作请求的原始资料

学生、导师、数据和图片均为模拟材料。初稿有 20 段正文和 3 条 Word 原生批注。摘要和第三、四章留待撰写，第四章故意保留了一句缺乏统计依据的断言，供核对局部改写及批注处理。

在独立的输入目录中使用下列文件的副本，另存成稿。保留初稿用于前后比对。

- `draft.docx` 含初稿、各章提纲和批注。
- `../aidata/data.xlsx` 含模拟读数及工作表公式，`../aidata/rules.pdf` 是学校格式要求。
- `../aidata/apparatus.png`、`../aidata/texture-a.png`、`../aidata/texture-b.png` 是装置和双图排版素材。
- `source.md` 是文字版备份，含完整初稿、导师意见、实验条件、原始读数、图片说明和格式要求。用到文字版时，在验收记录中注明。单凭文字版无法验证原生批注读取和电子表格解析。

`../aidata/materials.json` 包含预计算结果，仅供测试核对。将它和本说明、校验脚本、旧成稿及验收记录留在输入目录之外。

## 检查输入

在仓库根目录运行以下命令，核对初稿段落、批注标识和正文位置，以及文字版对原始读数、图片说明和模板要求的转录。

```powershell
node tests/dw001-qa/swarm/onedata/verify.cjs
```

可进一步使用本地 Chrome 和项目的编辑面板测试入口，只读核对三条批注的锚定原文和全部段落。以下命令将调用清单写入新的临时文件。

```powershell
$turn = New-TemporaryFile
[IO.File]::WriteAllText($turn.FullName, '{"calls":[{"name":"docx_read_comments","args":{}},{"name":"docx_read_blocks","args":{"startBlockIndex":0,"endBlockIndex":19}}]}')
node tests/dw001-qa/swarm/airun/live.cjs tests/dw001-qa/swarm/onedata/draft.docx $turn.FullName
```

把输出中 `Evidence` 所示目录下的 `panel.json` 路径作为 `verify.cjs` 的第一个参数再运行一次。上述检查不调用模型，不覆盖主聊天、成稿质量、保存重开和上游对比验收。
