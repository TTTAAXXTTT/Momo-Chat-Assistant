package work.liaoran.fixture;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final String TITLE = "安卓回环测试";
    private static final int TEXT = 0xff182a23;
    private static final int ACCENT = 0xff1d6855;
    private static final int WHITE = Color.WHITE;
    private static final long POLL_DELAY_MS = 520;

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private TextView title;
    private TextView thread;
    private TextView inboundId;
    private TextView inboundBody;
    private TextView sentCount;
    private TextView outgoingId;
    private TextView outgoingBody;
    private TextView lastRole;
    private TextView status;
    private EditText draft;
    private Button send;
    private String endpoint;
    private String session;
    private String currentInbound = "";
    private String draftInbound = "";
    private long revision = -1;
    private boolean waitingForReply;
    private boolean started;
    private boolean busy;
    private boolean sending;
    private int generation;

    private final Runnable poll = new Runnable() {
        @Override public void run() {
            if (!started || endpoint == null) return;
            if (!busy && !sending) refresh();
            main.postDelayed(this, POLL_DELAY_MS);
        }
    };

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent intent = getIntent();
        session = intent.getStringExtra("session");
        endpoint = endpointFrom(session, intent.getIntExtra("port", 0));
        setupContent();
    }

    @Override protected void onStart() {
        super.onStart();
        started = true;
        main.post(poll);
    }

    @Override protected void onStop() {
        started = false;
        main.removeCallbacks(poll);
        super.onStop();
    }

    @Override protected void onDestroy() {
        generation++;
        worker.shutdownNow();
        super.onDestroy();
    }

    private static String endpointFrom(String session, int port) {
        if (session == null || !session.matches("[0-9a-f]{32}") || port < 1024 || port > 65535) return null;
        return "http://127.0.0.1:" + port + "/" + session + "/";
    }

    private void setupContent() {
        getWindow().setStatusBarColor(0xffe6eeea);
        getWindow().setNavigationBarColor(0xffe6eeea);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR);

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(0xffedf2f2);
        LinearLayout column = block();
        column.setPadding(dp(18), dp(15), dp(18), dp(15));
        column.setFocusableInTouchMode(true);
        scroll.addView(column);

        title = label(R.id.chat_title, "", 21, true);
        thread = label(R.id.thread_identity, "", 14, false);
        lastRole = label(R.id.last_role, "", 13, false);
        lastRole.setContentDescription("最新测试消息方");
        lastRole.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_YES);
        column.addView(title);
        column.addView(thread);
        column.addView(lastRole);

        LinearLayout incoming = card(column);
        incoming.addView(label(0, "收到的消息", 15, true));
        inboundId = label(R.id.inbound_id, "", 13, false);
        inboundBody = label(R.id.inbound_body, "", 17, false);
        incoming.addView(inboundId);
        incoming.addView(inboundBody);
        inboundId.setVisibility(View.GONE);
        inboundBody.setVisibility(View.GONE);

        LinearLayout sent = card(column);
        sent.addView(label(0, "已发送的消息", 15, true));
        sentCount = label(R.id.sent_count, "", 13, false);
        outgoingId = label(R.id.last_outgoing_id, "", 13, false);
        outgoingBody = label(R.id.last_outgoing_body, "", 17, false);
        sent.addView(sentCount);
        sent.addView(outgoingId);
        sent.addView(outgoingBody);
        outgoingId.setVisibility(View.GONE);
        outgoingBody.setVisibility(View.GONE);

        LinearLayout composer = card(column);
        TextView draftLabel = label(0, "测试回复草稿", 15, true);
        draftLabel.setLabelFor(R.id.draft);
        composer.addView(draftLabel);
        draft = new EditText(this);
        draft.setId(R.id.draft);
        draft.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        draft.setMinLines(2);
        draft.setMaxLines(4);
        draft.setTextColor(TEXT);
        draft.setTextSize(16);
        draft.setFilters(new InputFilter[] { new InputFilter.LengthFilter(500) });
        draft.setPadding(dp(10), dp(8), dp(10), dp(8));
        draft.setBackground(shape(WHITE, 8, 0xffa2baaf));
        composer.addView(draft, matched());
        draft.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence text, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence text, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable text) {
                draftInbound = text.length() == 0 ? "" : currentInbound;
            }
        });

        send = new Button(this);
        send.setId(R.id.send);
        send.setText("发送测试消息");
        send.setAllCaps(false);
        send.setTextColor(WHITE);
        send.setBackground(shape(ACCENT, 8, ACCENT));
        send.setEnabled(false);
        LinearLayout.LayoutParams sendLayout = matched();
        sendLayout.topMargin = dp(8);
        sendLayout.height = dp(46);
        composer.addView(send, sendLayout);
        send.setOnClickListener(view -> sendDraft());

        status = label(R.id.status, endpoint == null ? "请通过本机安卓验收启动此会话。" : "正在连接本机测试会话…", 13, false);
        composer.addView(status);
        setContentView(scroll);
        column.requestFocus();
    }

    private LinearLayout block() {
        LinearLayout block = new LinearLayout(this);
        block.setOrientation(LinearLayout.VERTICAL);
        return block;
    }

    private LinearLayout card(LinearLayout parent) {
        LinearLayout card = block();
        card.setPadding(dp(12), dp(10), dp(12), dp(10));
        card.setBackground(shape(WHITE, 10, 0xffd2dfd9));
        LinearLayout.LayoutParams layout = matched();
        layout.topMargin = dp(10);
        parent.addView(card, layout);
        return card;
    }

    private TextView label(int id, String message, int size, boolean bold) {
        TextView label = new TextView(this);
        if (id != 0) label.setId(id);
        label.setText(message);
        label.setTextSize(size);
        label.setTextColor(TEXT);
        if (bold) label.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        label.setPadding(0, dp(2), 0, dp(2));
        return label;
    }

    private int dp(int size) {
        return Math.round(size * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable shape(int color, int radius, int stroke) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radius));
        shape.setStroke(dp(1), stroke);
        return shape;
    }

    private LinearLayout.LayoutParams matched() {
        return new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
    }

    private void refresh() {
        busy = true;
        final int active = generation;
        worker.execute(() -> {
            final JSONObject result = safeRequest("api/state", null);
            main.post(() -> {
                if (active != generation) return;
                busy = false;
                if (result != null) {
                    try {
                        render(result);
                    } catch (Exception ignored) {
                        status.setText("本机测试会话返回了无效状态。");
                        send.setEnabled(false);
                    }
                } else if (revision < 0) {
                    status.setText("等待本机测试会话上线。");
                }
            });
        });
    }

    private void render(JSONObject result) throws Exception {
        if (!TITLE.equals(result.getString("title")) || !session.equals(result.getString("thread"))) {
            throw new IllegalStateException("fixture identity mismatch");
        }
        long update = result.getLong("revision");
        if (update <= revision) return;
        JSONObject incoming = result.optJSONObject("inbound");
        JSONArray sent = result.getJSONArray("sent");
        JSONObject last = sent.length() == 0 ? null : sent.getJSONObject(sent.length() - 1);
        boolean first = revision < 0;
        String oldInbound = currentInbound;
        currentInbound = incoming == null ? "" : incoming.getString("id");
        revision = update;
        title.setText(TITLE);
        thread.setText(session);
        String latestRole = result.isNull("lastRole") ? "" : result.getString("lastRole");
        lastRole.setText(latestRole);
        waitingForReply = "peer".equals(latestRole);
        inboundId.setText(currentInbound);
        inboundBody.setText(incoming == null ? "" : incoming.getString("body"));
        inboundId.setVisibility(incoming == null ? View.GONE : View.VISIBLE);
        inboundBody.setVisibility(incoming == null ? View.GONE : View.VISIBLE);
        sentCount.setText(Integer.toString(sent.length()));
        outgoingId.setText(last == null ? "" : last.getString("id"));
        outgoingBody.setText(last == null ? "" : last.getString("body"));
        outgoingId.setVisibility(last == null ? View.GONE : View.VISIBLE);
        outgoingBody.setVisibility(last == null ? View.GONE : View.VISIBLE);
        send.setEnabled(waitingForReply && !sending);
        if (first) status.setText("");
        if (!first && !currentInbound.equals(oldInbound) && draft.length() != 0) {
            status.setText("收到新测试消息，请重新核对草稿。");
        }
    }

    private void sendDraft() {
        String body = draft.getText().toString().trim();
        if (body.isEmpty() || sending || !waitingForReply || currentInbound.isEmpty()) return;
        if (!currentInbound.equals(draftInbound)) {
            status.setText("测试消息已更新，当前草稿未发送。");
            return;
        }
        final JSONObject payload = new JSONObject();
        try {
            payload.put("inboundId", currentInbound);
            payload.put("body", body);
        } catch (Exception ignored) {
            return;
        }
        sending = true;
        send.setEnabled(false);
        final int active = generation;
        worker.execute(() -> {
            final JSONObject result = safeRequest("api/send", payload);
            main.post(() -> {
                if (active != generation) return;
                sending = false;
                send.setEnabled(waitingForReply);
                if (result == null) {
                    status.setText("发送测试消息失败，草稿已保留。");
                    return;
                }
                try {
                    render(result);
                    draft.setText("");
                    InputMethodManager keyboard = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                    if (keyboard != null) keyboard.hideSoftInputFromWindow(draft.getWindowToken(), 0);
                    draft.clearFocus();
                    status.setText("已写入本机测试会话。");
                } catch (Exception ignored) {
                    status.setText("无法确认发送结果，草稿已保留。");
                }
            });
        });
    }

    private JSONObject safeRequest(String path, JSONObject payload) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(endpoint + path).openConnection(Proxy.NO_PROXY);
            connection.setConnectTimeout(2500);
            connection.setReadTimeout(2500);
            connection.setInstanceFollowRedirects(false);
            if (payload != null) {
                byte[] body = payload.toString().getBytes(StandardCharsets.UTF_8);
                connection.setRequestMethod("POST");
                connection.setRequestProperty("Content-Type", "application/json");
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(body.length);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(body);
                }
            }
            if (connection.getResponseCode() != 200) return null;
            try (InputStream input = connection.getInputStream();
                 BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                StringBuilder body = new StringBuilder();
                for (String line; (line = reader.readLine()) != null;) {
                    body.append(line);
                    if (body.length() > 100_000) return null;
                }
                return new JSONObject(body.toString());
            }
        } catch (Exception ignored) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }
}
