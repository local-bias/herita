import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

const WORKSPACE_PACKAGE_DIRS = new Map([
  ['@herita/archive-format', resolve(rootDir, 'packages/archive-format')],
  ['@herita/archive-core', resolve(rootDir, 'packages/archive-core')],
  ['@herita/relation-engine', resolve(rootDir, 'packages/relation-engine')],
  ['@herita/test-fixtures', resolve(rootDir, 'packages/test-fixtures')],
]);

const LICENSE_FILE_NAMES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.MD',
  'LICENSE.txt',
  'LICENSE.TXT',
  'LICENCE',
  'LICENCE.md',
  'LICENCE.txt',
  'COPYING',
];

const readJson = (filePath) => JSON.parse(readFileSync(filePath, 'utf8'));

const findPackageDir = (fromDir, pkgName) => {
  if (WORKSPACE_PACKAGE_DIRS.has(pkgName)) {
    return WORKSPACE_PACKAGE_DIRS.get(pkgName);
  }
  const req = createRequire(resolve(fromDir, 'package.json'));
  try {
    return dirname(req.resolve(`${pkgName}/package.json`));
  } catch {
    // package.json が exports に含まれない場合のフォールバック
    let cursor = fromDir;
    for (;;) {
      const candidate = resolve(cursor, 'node_modules', pkgName, 'package.json');
      if (existsSync(candidate)) {
        return dirname(candidate);
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return null;
  }
};

const APACHE_2_0_FULL_TEXT = `                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS`;

const NOTICE_FILE_NAMES = ['NOTICE', 'NOTICE.txt', 'NOTICE.md'];

const readNoticeText = (pkgDir) => {
  const entries = readdirSync(pkgDir);
  for (const preferred of NOTICE_FILE_NAMES) {
    const matched = entries.find((e) => e.toLowerCase() === preferred.toLowerCase());
    if (matched) {
      return readFileSync(resolve(pkgDir, matched), 'utf8').trim();
    }
  }
  return null;
};

const readLicenseText = (pkgDir, licenseId) => {
  const entries = readdirSync(pkgDir);
  for (const preferred of LICENSE_FILE_NAMES) {
    const matched = entries.find((e) => e.toLowerCase() === preferred.toLowerCase());
    if (matched) {
      return readFileSync(resolve(pkgDir, matched), 'utf8').trim();
    }
  }
  if (licenseId === 'Apache-2.0') {
    return APACHE_2_0_FULL_TEXT;
  }
  return null;
};

const normalizeRepoUrl = (raw) =>
  raw
    .trim()
    .replace(/^git\+/, '')
    .replace(/^ssh:\/\/git@github\.com\//, 'https://github.com/')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/\.git$/, '');

const formatRepositoryUrl = (repo, homepage) => {
  if (typeof repo === 'string' && repo.trim()) {
    return normalizeRepoUrl(repo);
  }
  if (repo && typeof repo === 'object' && typeof repo.url === 'string' && repo.url.trim()) {
    return normalizeRepoUrl(repo.url);
  }
  if (typeof homepage === 'string' && homepage.trim()) {
    return homepage.trim();
  }
  return null;
};

const compareCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const buildFence = (text) => {
  let maxRun = 2;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) {
      maxRun = m[0].length;
    }
  }
  return '`'.repeat(maxRun + 1);
};

const collectRuntimeDependencies = (entryPackageDir, { excludePrefixes = [] } = {}) => {
  const visitedDirs = new Set();
  const thirdParty = new Map();

  const walk = (pkgDir) => {
    const absDir = realpathSync(resolve(pkgDir));
    if (visitedDirs.has(absDir)) return;
    visitedDirs.add(absDir);

    const pkgJsonPath = resolve(absDir, 'package.json');
    if (!existsSync(pkgJsonPath)) return;
    const pkg = readJson(pkgJsonPath);
    const deps = pkg.dependencies ?? {};

    for (const depName of Object.keys(deps).sort()) {
      if (excludePrefixes.some((prefix) => depName.startsWith(prefix))) {
        continue;
      }
      const depDir = findPackageDir(absDir, depName);
      if (!depDir) {
        throw new Error(`依存パッケージ "${depName}" を ${absDir} から解決できませんでした。`);
      }
      if (WORKSPACE_PACKAGE_DIRS.has(depName)) {
        walk(depDir);
        continue;
      }
      const depPkg = readJson(resolve(depDir, 'package.json'));
      const key = `${depPkg.name}@${depPkg.version}`;
      if (!thirdParty.has(key)) {
        const licenseId =
          typeof depPkg.license === 'string'
            ? depPkg.license
            : typeof depPkg.license?.type === 'string'
              ? depPkg.license.type
              : 'UNKNOWN';
        const licenseText = readLicenseText(depDir, licenseId);
        const noticeText = readNoticeText(depDir);
        thirdParty.set(key, {
          name: depPkg.name,
          version: depPkg.version,
          license: licenseId,
          sourceUrl: formatRepositoryUrl(depPkg.repository, depPkg.homepage),
          licenseText,
          noticeText,
        });
      }
      walk(depDir);
    }
  };

  walk(entryPackageDir);
  return [...thirdParty.values()].sort(
    (a, b) => compareCodeUnit(a.name, b.name) || compareCodeUnit(a.version, b.version)
  );
};

const renderThirdPartyMarkdown = ({ title, intro, usageNotes, packages }) => {
  const lines = [
    `# ${title}`,
    '',
    '<!-- This file is auto-generated by scripts/generate-third-party-licenses.mjs. Do not edit manually. -->',
    '',
    intro,
    '',
    '## Summary',
    '',
    '| Package | Version | License |',
    '| --- | --- | --- |',
  ];

  for (const pkg of packages) {
    lines.push(`| ${pkg.name} | \`${pkg.version}\` | ${pkg.license} |`);
  }

  lines.push('', '## Component Notices and License Texts', '');

  for (const pkg of packages) {
    lines.push(`### ${pkg.name}`);
    lines.push('');
    lines.push(`- **Version**: \`${pkg.version}\``);
    lines.push(`- **License**: ${pkg.license}`);
    if (pkg.sourceUrl) {
      lines.push(`- **Source**: ${pkg.sourceUrl}`);
    }
    const note = usageNotes[pkg.name];
    if (note) {
      lines.push(`- **Usage**: ${note}`);
    }
    lines.push('');
    if (pkg.licenseText) {
      const normalized = pkg.licenseText.replace(/\r\n?/g, '\n');
      const fence = buildFence(normalized);
      lines.push(`${fence}text`);
      lines.push(normalized);
      lines.push(fence);
    } else {
      lines.push(`License: ${pkg.license} (no standalone LICENSE file distributed in package).`);
    }
    if (pkg.noticeText) {
      const normalizedNotice = pkg.noticeText.replace(/\r\n?/g, '\n');
      const noticeFence = buildFence(normalizedNotice);
      lines.push('');
      lines.push('#### NOTICE');
      lines.push('');
      lines.push(`${noticeFence}text`);
      lines.push(normalizedNotice);
      lines.push(noticeFence);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
};

const SHARED_USAGE_NOTES = {
  '@sqlite.org/sqlite-wasm':
    'The compiled sqlite3.wasm binary is embedded in gzip/base64 form in packages/archive-core/src/sqlite/generated/sqlite3-wasm-gzip.ts and redistributed inside @herita/archive-core and herita-viewer.html so SQLite FTS5 search operates completely offline.',
  '@fontsource/ibm-plex-mono':
    'Bundled in the Web/PWA viewer build (apps/archive-viewer/dist) only; not embedded in the single-file offline HTML (herita-viewer.html).',
  '@fontsource/ibm-plex-sans-jp':
    'Bundled in the Web/PWA viewer build (apps/archive-viewer/dist) only; not embedded in the single-file offline HTML (herita-viewer.html).',
};

const targets = [
  {
    outputPath: resolve(rootDir, 'THIRD_PARTY_LICENSES.md'),
    title: 'Third-Party Licenses',
    intro:
      'This document lists the third-party open-source components bundled into the Herita offline/Web archive viewer (`herita-viewer.html`) and core libraries, along with their copyright notices and license texts.',
    packages: collectRuntimeDependencies(resolve(rootDir, 'apps/archive-viewer')),
  },
  {
    outputPath: resolve(rootDir, 'packages/archive-core/THIRD_PARTY_LICENSES.md'),
    title: 'Third-Party Licenses (@herita/archive-core)',
    intro:
      'This document lists the third-party open-source components embedded in or directly depended on by `@herita/archive-core` (including the embedded SQLite WASM binary).',
    packages: collectRuntimeDependencies(resolve(rootDir, 'packages/archive-core')),
  },
];

const checkOnly = process.argv.includes('--check');
let mismatch = false;

for (const target of targets) {
  const rendered = renderThirdPartyMarkdown({
    title: target.title,
    intro: target.intro,
    usageNotes: SHARED_USAGE_NOTES,
    packages: target.packages,
  });

  if (checkOnly) {
    const existing = existsSync(target.outputPath)
      ? readFileSync(target.outputPath, 'utf8').replace(/\r\n/g, '\n')
      : '';
    if (existing !== rendered) {
      console.error(`Out of sync: ${target.outputPath}`);
      mismatch = true;
    }
  } else {
    writeFileSync(target.outputPath, rendered, 'utf8');
    console.log(
      `Generated ${target.outputPath} (${target.packages.length} packages, ${rendered.length.toLocaleString()} chars)`
    );
  }
}

if (mismatch) {
  console.error('Run `pnpm run generate:licenses` to update THIRD_PARTY_LICENSES.md files.');
  process.exit(1);
}
