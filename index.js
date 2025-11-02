#!/usr/bin/env node

/**
 * mac-apps-cli
 * A Node.js CLI for macOS Applications folder analysis.
 *
 * Features:
 *  - Scans /Applications and ~/Applications for .app bundles
 *  - Reads last-used metadata via `mdls` (falls back to mtime)
 *  - Gets folder size with `du -sk`
 *  - Produces HTML (Tailwind dark theme) with Chart.js charts
 *  - Produces CSV report
 *  - Shows KPIs and suggestions for apps not used in X months
 *  - Provides a safe, copyable shell command (asks confirmation) to move an app to Trash
 */

import { program } from "commander";
import fs from "fs";
import path from "path";
import os from "os";
import child_process from "child_process";
import chalk from "chalk";
import ora from "ora";
import { createObjectCsvWriter } from "csv-writer";
import { openResource } from "open-resource";

const exec = (cmd) => {
  try {
    return child_process.execSync(cmd, { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};

function findAppBundles() {
  const candidates = ["/Applications", path.join(os.homedir(), "Applications")];
  const apps = [];

  for (const folder of candidates) {
    if (!fs.existsSync(folder)) continue;
    const entries = fs.readdirSync(folder, { withFileTypes: true });
    for (const e of entries) {
      if (e.name.endsWith(".app")) {
        apps.push(path.join(folder, e.name));
      } else if (e.isDirectory()) {
        const possible = path.join(folder, e.name);
        try {
          const nested = fs.readdirSync(possible);
          nested.forEach((n) => {
            if (n.endsWith(".app")) apps.push(path.join(possible, n));
          });
        } catch {
          // ignore
        }
      }
    }
  }

  return Array.from(new Set(apps));
}

function getAppMetadata(appPath) {
  const name = path.basename(appPath, ".app");

  // Size
  let sizeKb = null;
  try {
    const out = exec(`du -sk "${appPath}" 2>/dev/null | awk '{print $1}'`);
    sizeKb = out ? parseInt(out, 10) : null;
  } catch {
    sizeKb = null;
  }

  // Last Used
  let lastUsedRaw = "";
  try {
    lastUsedRaw = exec(`mdls -name kMDItemLastUsedDate -raw "${appPath}" 2>/dev/null`);
  } catch {
    lastUsedRaw = "";
  }

  let lastUsed = null;
  if (lastUsedRaw && lastUsedRaw !== "(null)") {
    const parsed = new Date(lastUsedRaw);
    if (!isNaN(parsed)) lastUsed = parsed.toISOString();
  }

  // ✅ fallback: use file modification date if Spotlight doesn’t report
  if (!lastUsed) {
    try {
      const stats = fs.statSync(appPath);
      lastUsed = stats.mtime.toISOString();
    } catch {
      lastUsed = null;
    }
  }

  return { name, path: appPath, sizeKb, lastUsed };
}

function daysSince(isoDate) {
  if (!isoDate) return null;
  const then = new Date(isoDate);
  const diff = Date.now() - then.getTime();
  return Math.floor(diff / (1000 * 60 * 60 * 24));
}

/**
 * Generates an HTML report for macOS applications
 */
export function generateHtmlReport(apps, outputPath) {
  const totalApps = apps.length;
  const totalSize = apps.reduce((a, b) => a + parseFloat(b.sizeMB || 0), 0).toFixed(1);
  const unused3Months = apps.filter((a) => a.daysSinceUsed > 90).length;
  const unused6Months = apps.filter((a) => a.daysSinceUsed > 180).length;

  const chartLabels = apps.map((a) => a.name);
  const chartData = apps.map((a) => parseFloat(a.sizeMB || 0));

  const csvData = [
    ["Name", "Path", "Size(MB)", "Last Used", "Days Since Used"],
    ...apps.map((a) => [a.name, a.path, a.sizeMB, a.lastUsed, a.daysSinceUsed]),
  ]
    .map((r) => r.join(","))
    .join("\n");

  const csvPath = path.join(path.dirname(outputPath), "apps_report.csv");
  fs.writeFileSync(csvPath, csvData);

  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>macOS Applications Report</title>
 <link rel="icon" type="image/x-icon" href="https://mohan-chinnappan-n5.github.io/dfv/img/mc_favIcon.ico" />
<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
<script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gray-900 text-gray-100 font-sans">
  <div class="p-6 max-w-7xl mx-auto">
    <h1 class="text-3xl font-bold mb-6 text-center text-teal-400">💻 macOS Applications Report</h1>

    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 mb-10">
      <div class="bg-gray-800 p-4 rounded-2xl shadow"><h2 class="text-gray-400 text-sm">Total Apps</h2><p class="text-2xl font-semibold text-teal-300">${totalApps}</p></div>
      <div class="bg-gray-800 p-4 rounded-2xl shadow"><h2 class="text-gray-400 text-sm">Total Size (MB)</h2><p class="text-2xl font-semibold text-blue-300">${totalSize}</p></div>
      <div class="bg-gray-800 p-4 rounded-2xl shadow"><h2 class="text-gray-400 text-sm">Unused > 3 Months</h2><p class="text-2xl font-semibold text-yellow-300">${unused3Months}</p></div>
      <div class="bg-gray-800 p-4 rounded-2xl shadow"><h2 class="text-gray-400 text-sm">Unused > 6 Months</h2><p class="text-2xl font-semibold text-red-400">${unused6Months}</p></div>
    </div>

    <div class="bg-gray-800 rounded-2xl p-4 mb-8">
      <canvas id="sizeChart"></canvas>
    </div>

    <div class="flex justify-between items-center mb-4">
      <input type="text" id="searchInput" placeholder="🔍 Search apps..." class="px-3 py-2 w-1/2 bg-gray-800 text-gray-200 rounded-lg focus:ring-2 focus:ring-teal-500 outline-none" />
      <a href="${path.basename(csvPath)}" download class="bg-teal-600 hover:bg-teal-500 px-4 py-2 rounded-lg text-white font-semibold">⬇️ Download CSV</a>
    </div>

    <table id="appsTable" class="min-w-full text-sm text-gray-300 border border-gray-700 rounded-xl overflow-hidden">
      <thead class="bg-gray-700 text-gray-200 cursor-pointer select-none">
        <tr>
          <th class="px-4 py-2 text-left" data-col="0">Name ⬍</th>
          <th class="px-4 py-2 text-left" data-col="1">Size (MB) ⬍</th>
          <th class="px-4 py-2 text-left" data-col="2">Last Used ⬍</th>
          <th class="px-4 py-2 text-left" data-col="3">Days Since Used ⬍</th>
        </tr>
      </thead>
      <tbody>
        ${apps
          .map(
            (app) => `
          <tr class="border-t border-gray-700 hover:bg-gray-800 transition">
            <td class="px-4 py-2">${escapeHtml(app.name)}</td>
            <td class="px-4 py-2">${app.sizeMB}</td>
            <td class="px-4 py-2">${app.lastUsed || "unknown"}</td>
            <td class="px-4 py-2">${app.daysSinceUsed ?? "?"}</td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>

    <p class="text-gray-400 text-sm mt-6">📄 CSV report generated at: <span class="text-teal-400">${csvPath}</span></p>
  </div>

<script>
// --- Chart.js ---
new Chart(document.getElementById('sizeChart'), {
  type: 'bar',
  data: {
    labels: ${JSON.stringify(chartLabels)},
    datasets: [{
      label: 'App Size (MB)',
      data: ${JSON.stringify(chartData)},
      backgroundColor: 'rgba(56,189,248,0.5)',
      borderColor: 'rgb(56,189,248)',
      borderWidth: 1
    }]
  },
  options: {
    responsive: true,
    scales: {
      x: { ticks: { color: '#9ca3af' } },
      y: { ticks: { color: '#9ca3af' } }
    },
    plugins: {
      legend: { labels: { color: '#9ca3af' } }
    }
  }
});

// --- Search filter ---
document.getElementById('searchInput').addEventListener('input', function() {
  const filter = this.value.toLowerCase();
  const rows = document.querySelectorAll('#appsTable tbody tr');
  rows.forEach(row => {
    const text = row.innerText.toLowerCase();
    row.style.display = text.includes(filter) ? '' : 'none';
  });
});

// --- Column sorting ---
document.querySelectorAll('#appsTable th').forEach(th => {
  th.addEventListener('click', () => {
    const table = th.closest('table');
    const tbody = table.querySelector('tbody');
    const index = parseInt(th.dataset.col);
    const rows = Array.from(tbody.querySelectorAll('tr'));
    const asc = th.dataset.asc !== 'true';
    th.dataset.asc = asc;

    rows.sort((a, b) => {
      const aText = a.children[index].innerText.trim();
      const bText = b.children[index].innerText.trim();
      const aNum = parseFloat(aText);
      const bNum = parseFloat(bText);
      if (!isNaN(aNum) && !isNaN(bNum)) return asc ? aNum - bNum : bNum - aNum;
      return asc ? aText.localeCompare(bText) : bText.localeCompare(aText);
    });

    rows.forEach(r => tbody.appendChild(r));
  });
});
</script>

</body>
</html>
`;

  fs.writeFileSync(outputPath, html);
  console.log(`✅ HTML report generated: ${outputPath}`);
  console.log(`📄 CSV report generated: ${csvPath}`);
}

function escapeHtml(text) {
  return text
    ? text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
    : "";
}



// CSV writer helper
async function writeCsv(data, outPath) {
  const header = [
    { id: "name", title: "name" },
    { id: "path", title: "path" },
    { id: "sizeKb", title: "sizeKb" },
    { id: "lastUsed", title: "lastUsed" },
    { id: "daysSinceLastUsed", title: "daysSinceLastUsed" },
  ];
  const csvWriter = createObjectCsvWriter({ path: outPath, header });
  const records = data.map((d) => ({
    name: d.name,
    path: d.path,
    sizeKb: d.sizeKb || "",
    lastUsed: d.lastUsed || "",
    daysSinceLastUsed: d.lastUsed ? daysSince(d.lastUsed) : "",
  }));
  await csvWriter.writeRecords(records);
}

program
  .name("mac-apps")
  .description("macOS Applications folder inspector - HTML report, KPIs, charts, suggestions to delete unused apps")
  .option("-o, --out-html <file>", "Write HTML report to file", "mac-apps-report.html")
  .option("-c, --out-csv <file>", "Write CSV report to file", "mac-apps-report.csv")
  .option("-t, --threshold-days <n>", "Threshold in days to consider an app unused (default 90)", parseInt, 90)
  .option("--skip-csv", "Do not write CSV")
  .option("--skip-html", "Do not write HTML")
  .option("--list", "Print a short list to console")
  .action(async (opts) => {
    const spinner = ora("Scanning Applications...").start();

    try {
      const apps = findAppBundles();
      const metadata = apps.map((p) => getAppMetadata(p));

      spinner.succeed(`Found ${metadata.length} apps`);

      const totalKb = metadata.reduce((s, a) => s + (a.sizeKb || 0), 0);
      const totalApps = metadata.length;
      const totalMb = (totalKb / 1024).toFixed(2);

      const unused = metadata.filter((a) => {
        const d = daysSince(a.lastUsed);
        return d !== null && d >= opts.thresholdDays;
      });

      console.log(chalk.bold("\nKPIs"));
      console.log(`Total apps: ${chalk.cyan(totalApps)}`);
      console.log(`Total size: ${chalk.cyan(totalMb + " MB")}`);
      console.log(`Unused (>= ${opts.thresholdDays} days): ${chalk.yellow(unused.length)}`);

      if (opts.list) {
        console.log(chalk.bold("\nApps:"));
        metadata.forEach((a) => {
          const days = a.lastUsed ? daysSince(a.lastUsed) + " days ago" : "unknown";
          console.log(`- ${a.name} | ${(a.sizeKb / 1024).toFixed(2)} MB | lastUsed: ${a.lastUsed ?? "unknown"} (${days})`);
        });
      }

      if (!opts.skipCsv) {
        spinner.start("Writing CSV...");
        await writeCsv(metadata, opts.outCsv);
        spinner.succeed(`CSV written to ${opts.outCsv}`);
      }

      if (!opts.skipHtml) {
        spinner.start("Writing HTML...");

        const preparedApps = metadata.map((a) => ({
          ...a,
          sizeMB: a.sizeKb ? (a.sizeKb / 1024).toFixed(2) : 0,
          daysSinceUsed: a.lastUsed ? daysSince(a.lastUsed) : null,
        }));

        generateHtmlReport(preparedApps, opts.outHtml);

        spinner.succeed(`HTML report written to ${opts.outHtml}`);
        openResource(opts.outHtml);
      }

      console.log("\nDone.");
    } catch (err) {
      spinner.fail("Failed");
      console.error(err);
      process.exit(1);
    }
  });

program.parse(process.argv);
