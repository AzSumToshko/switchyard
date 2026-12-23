// A window of the tests' own to read and work: WinForms, in a process of its own, shown behind
// every other window and never activated, so it does not get in the way of whoever is at the computer.
const FORM = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System; using System.Drawing; using System.Windows.Forms; using System.Runtime.InteropServices;
public class Quiet : Form {
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint f);
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { CreateParams p = base.CreateParams; if (Tag as string != "live") p.ExStyle |= 0x08000000; return p; } }
  public void Behind() { SetWindowPos(Handle, new IntPtr(1), 0, 0, 0, 0, 0x13); }
}
'@
[System.Windows.Forms.Application]::EnableVisualStyles()
$live = $env:SY_TEST_LIVE -eq '1'
$f = New-Object Quiet; if ($live) { $f.Tag = 'live' }
$f.Text = $env:SY_TEST_TITLE; $f.StartPosition = 'Manual'; $f.Location = New-Object System.Drawing.Point 200, 200; $f.ClientSize = New-Object System.Drawing.Size 560, 420; $f.ShowInTaskbar = $live
function Add($type, $name, $text, $x, $y, $w, $h) { $c = New-Object "System.Windows.Forms.$type"; $c.Name = $name; if ($text) { $c.Text = $text }; $c.SetBounds($x, $y, $w, $h); $f.Controls.Add($c); $c }
$menu = New-Object System.Windows.Forms.MenuStrip; $file = New-Object System.Windows.Forms.ToolStripMenuItem '&File'; $menu.Items.Add($file) | Out-Null
$said = Add 'Label' 'said' 'Nothing yet' 20 380 500 20
$saveAs = $file.DropDownItems.Add('Save &As...'); $saveAs.Add_Click({ $said.Text = 'Menu: save as' })
$export = New-Object System.Windows.Forms.ToolStripMenuItem 'Export'; $file.DropDownItems.Add($export) | Out-Null
$pdf = $export.DropDownItems.Add('PDF'); $pdf.Add_Click({ $said.Text = 'Menu: export pdf' })
$f.Controls.Add($menu); $f.MainMenuStrip = $menu
[void](Add 'Label' 'nameLabel' 'Name' 20 40 80 20); $name = Add 'TextBox' 'nameBox' 'Ann' 110 38 160 22
[void](Add 'Label' 'secretLabel' 'Password' 20 70 80 20); $secret = Add 'TextBox' 'secretBox' 'hunter2' 110 68 160 22; $secret.UseSystemPasswordChar = $true
$save = Add 'Button' 'saveButton' 'Save' 300 36 90 26; $save.Add_Click({ $said.Text = 'Saved ' + $name.Text })
$off = Add 'Button' 'offButton' 'Delete' 400 36 90 26; $off.Enabled = $false
$news = Add 'CheckBox' 'newsBox' 'Newsletter' 300 68 120 22
$plan = Add 'ComboBox' 'planBox' $null 110 100 160 22; $plan.DropDownStyle = 'DropDownList'; $plan.AccessibleName = 'Plan'; [void]$plan.Items.AddRange(@('Free', 'Pro', 'Team')); $plan.SelectedIndex = 0
$list = Add 'ListBox' 'cities' $null 20 140 160 110; $list.AccessibleName = 'Cities'; 1..60 | ForEach-Object { [void]$list.Items.Add("City $_") }
$notes = Add 'RichTextBox' 'notes' 'First line' 200 140 330 110; $notes.AccessibleName = 'Notes'
$volume = Add 'TrackBar' 'volume' $null 20 270 200 40; $volume.AccessibleName = 'Volume'; $volume.Maximum = 100; $volume.Value = 10
$ask = Add 'Button' 'askButton' 'Ask' 300 270 90 26
$ask.Add_Click({ $d = New-Object Quiet; $d.Text = 'Sure?'; $d.StartPosition = 'Manual'; $d.Location = New-Object System.Drawing.Point 260, 300; $d.ClientSize = New-Object System.Drawing.Size 240, 90; $d.ShowInTaskbar = $false; $yes = New-Object System.Windows.Forms.Button; $yes.Text = 'Yes'; $yes.SetBounds(20, 30, 80, 26); $yes.DialogResult = 'Yes'; $d.Controls.Add($yes); $r = $d.ShowDialog($f); $said.Text = "Answer $r" })
$pad = Add 'Panel' 'pad' $null 420 270 110 90; $pad.AccessibleName = 'Pad'; $pad.BackColor = 'SteelBlue'; $pad.Add_MouseClick({ param($s, $e) $said.Text = "Pad $($e.Button) $($e.X),$($e.Y)" })
$ctx = New-Object System.Windows.Forms.ContextMenuStrip; [void]$ctx.Items.Add('Copy'); $ren = $ctx.Items.Add('Rename'); $ren.Add_Click({ $said.Text = 'Context: rename' }); $list.ContextMenuStrip = $ctx
$f.Add_Shown({ if (-not $live) { $f.Behind() }; [Console]::Out.WriteLine("shown $($f.Handle.ToInt64())") })
# Ends with the test even when that is killed.
$t = New-Object System.Windows.Forms.Timer; $t.Interval = 100000; $t.Add_Tick({ $f.Close() }); $t.Start()
[System.Windows.Forms.Application]::Run($f)
`;

export interface TestWindow {
  hwnd: number;
  title: string;
  pid: number;
  close(): Promise<void>;
}

export async function openTestWindow(options: { live?: boolean } = {}): Promise<TestWindow> {
  const title = `Switchyard test ${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", FORM], { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, SY_TEST_TITLE: title, SY_TEST_LIVE: options.live ? "1" : "0" } });
  const reader = child.stdout.getReader();
  let out = "";
  while (!/shown \d+\r?\n/.test(out)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the test window did not open: ${out}${await new Response(child.stderr).text()}`);
    out += new TextDecoder().decode(value);
  }
  return {
    hwnd: Number(/shown (\d+)/.exec(out)![1]), title, pid: child.pid,
    close: async () => {
      child.kill();
      await child.exited;
    },
  };
}
