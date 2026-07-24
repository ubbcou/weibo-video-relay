# Issue tracker: Local Markdown

项目规格与任务保存在 `.scratch/`。

## Conventions

- 每个功能一个目录：`.scratch/<feature-slug>/`
- 项目规格：`.scratch/<feature-slug>/spec.md`
- 每个 Task 独立保存：`.scratch/<feature-slug>/issues/<NN>-<slug>.md`
- Task 从 `01` 开始按依赖顺序编号
- `Status:` 记录任务状态
- 讨论记录追加在 `## Comments` 下

## Publish and fetch

- 当技能要求发布到 Issue Tracker 时，在 `.scratch/<feature-slug>/` 下创建对应文件。
- 当技能要求读取 Task 时，读取用户提供的路径或编号对应文件。
