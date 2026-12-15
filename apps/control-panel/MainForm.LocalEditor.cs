namespace ClaudeToImControlPanel;

// Sensitive fields remain native controls: only the completion receipt reaches WebView2.
// Host the editor in the existing view and await an explicit decision without a modal message loop.
internal sealed partial class MainForm
{
    private bool _showingLocalEditor;
    private static readonly Color EditorAccent = Color.FromArgb(12, 108, 89);
    internal sealed class LocalEditor : Panel
    {
        private readonly TaskCompletionSource<DialogResult> _completion =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly Label _notice;
        internal Task<DialogResult> Completion => _completion.Task;
        internal void Finish(DialogResult result) => _completion.TrySetResult(result);
        internal void Notice(string message)
        {
            _notice.Text = message;
            _notice.Visible = true;
            ScrollControlIntoView(_notice);
        }

        internal LocalEditor(Form form)
        {
            Dock = DockStyle.Fill;
            AutoScroll = true;
            BackColor = Color.FromArgb(245, 248, 248);
            var body = new Panel { BackColor = Color.White, Padding = new Padding(10), AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink, Margin = Padding.Empty };
            var title = new Label { Left = 30, Top = 22, AutoSize = true, UseMnemonic = false, Text = form.Text,
                Font = new Font(form.Font.FontFamily, form.Font.Size + 3, FontStyle.Bold), ForeColor = EditorAccent };
            _notice = new Label { AutoSize = true, UseMnemonic = false, Visible = false,
                ForeColor = Color.FromArgb(159, 64, 36), Left = 30 };
            form.TopLevel = false;
            form.FormBorderStyle = FormBorderStyle.None;
            form.BackColor = Color.White;
            form.ForeColor = Color.FromArgb(30, 47, 55);
            form.Location = new Point(10, title.Bottom + 12);
            foreach (var button in form.Controls.OfType<Button>())
            {
                button.FlatStyle = FlatStyle.Flat;
                button.FlatAppearance.BorderColor = Color.FromArgb(211, 222, 223);
                button.BackColor = Color.FromArgb(245, 248, 248);
                if (button == form.AcceptButton)
                {
                    button.BackColor = EditorAccent;
                    button.ForeColor = Color.White;
                }
                if (button == form.CancelButton || button.DialogResult == DialogResult.Cancel)
                    button.Click += (_, _) => Finish(DialogResult.Cancel);
            }
            body.Controls.AddRange([title, form, _notice]);
            Controls.Add(body);
            form.Show();
            void LayoutCard()
            {
                form.Top = title.Bottom + 10;
                _notice.MaximumSize = new Size(Math.Max(200, form.Width - 40), 0);
                _notice.Top = form.Bottom;
                body.Location = new Point(Math.Max(0, (ClientSize.Width - body.Width) / 2),
                    Math.Clamp((ClientSize.Height - body.Height) / 3, 0, 72));
            }
            LayoutCard();
            Resize += (_, _) => LayoutCard();
            form.SizeChanged += (_, _) => { if (!IsDisposed && !Disposing) LayoutCard(); };
            Disposed += (_, _) => Finish(DialogResult.Cancel);
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            if (keyData != Keys.Escape) return base.ProcessCmdKey(ref msg, keyData);
            Finish(DialogResult.Cancel);
            return true;
        }
    }

    private static void CompleteLocalEditor(Form form)
    {
        if (form.Parent?.Parent is LocalEditor editor) editor.Finish(DialogResult.OK);
        else form.DialogResult = DialogResult.OK;
    }

    private static void LocalEditorError(Form form, string message)
    {
        if (form.Parent?.Parent is LocalEditor editor) editor.Notice(message);
        else throw new InvalidOperationException(message);
    }

    private async Task<DialogResult> ShowEditorAsync(Form form)
    {
        if (_showingLocalEditor || !IsSelectedView || _viewSwitchPending || IsDisposed)
            throw new InvalidOperationException("当前配置页不可用，请返回当前机器人后重试。");
        using var editor = new LocalEditor(form);
        var browser = _webView;
        _showingLocalEditor = true;
        try
        {
            browser.Enabled = false;
            _webShell.Controls.Add(editor);
            editor.BringToFront();
            editor.SelectNextControl(null, true, true, true, false);
            return await editor.Completion;
        }
        finally
        {
            _showingLocalEditor = false;
            // Caller still owns the form; it may need to consume a password once before disposal.
            form.Parent?.Controls.Remove(form);
            if (!browser.IsDisposed && IsCurrentBrowser(browser))
            {
                browser.Enabled = true;
                browser.Focus();
            }
        }
    }
}
