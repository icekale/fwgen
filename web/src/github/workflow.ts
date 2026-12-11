// 装进用户仓库的 GitHub Actions 流程文件。构建逻辑在 build.sh 里，这里只把它包进 YAML。
import script from './build.sh?raw';

export const WORKFLOW_FILE = 'fwgen-build.yml';
export const WORKFLOW_PATH = `.github/workflows/${WORKFLOW_FILE}`;
/** 流程用它给每次运行命名，页面靠这个名字找到自己触发的那次运行。 */
export const RUN_NAME_PREFIX = 'fwgen ';
/** 各步骤的名字。页面按它们显示进度，改名要两边一起改。 */
export const STEP_PREPARE = 'Prepare ImageBuilder';
export const STEP_MANIFEST = 'Check packages';
export const STEP_IMAGE = 'Build image';
export const STEP_PUBLISH = 'Publish';

const SCRIPT_END = 'FWGEN_SCRIPT_END';

/** 流程文件的全文。内容只取决于本站的版本，所以可以直接和仓库里的那份比较。 */
export function workflowYaml(): string {
  const indent = ' '.repeat(10);
  const body = script
    .replace(/\r\n/g, '\n')
    .trimEnd()
    .split('\n')
    .map((line) => (line ? indent + line : ''))
    .join('\n');
  return `# Installed and kept up to date by the firmware builder site. Edits are overwritten.
name: fwgen build
run-name: ${RUN_NAME_PREFIX}\${{ inputs.request_id }}

on:
  workflow_dispatch:
    inputs:
      request_id:
        description: Identifier of the build
        required: true
        type: string
      request:
        description: Build request (JSON)
        required: true
        type: string

permissions:
  contents: write

jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 60
    env:
      FWGEN_REQUEST_ID: \${{ inputs.request_id }}
    steps:
      - name: Set up
        run: |
          cat > "$RUNNER_TEMP/fwgen.sh" <<'${SCRIPT_END}'
${body}
${indent}${SCRIPT_END}
      - name: ${STEP_PREPARE}
        run: bash "$RUNNER_TEMP/fwgen.sh" prepare
      - name: ${STEP_MANIFEST}
        run: bash "$RUNNER_TEMP/fwgen.sh" manifest
      - name: ${STEP_IMAGE}
        run: bash "$RUNNER_TEMP/fwgen.sh" image
      - name: ${STEP_PUBLISH}
        env:
          GH_TOKEN: \${{ github.token }}
          GH_REPO: \${{ github.repository }}
        run: bash "$RUNNER_TEMP/fwgen.sh" publish
`;
}
