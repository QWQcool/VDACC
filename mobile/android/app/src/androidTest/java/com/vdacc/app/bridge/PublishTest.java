package com.vdacc.app.bridge;

import android.content.ContentUris;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.test.InstrumentationTestCase;
import java.io.File;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** 只在独立测试包和本次生成的名字上验证，可在已有用户成品的设备上运行。 */
@SuppressWarnings("deprecation")
public class PublishTest extends InstrumentationTestCase {
    public void testFailedCopyPreservesExistingFile() throws Exception {
        Context ctx = getInstrumentation().getTargetContext();
        assertTrue(ctx.getPackageName().contains(".testing"));
        assertNull("测试需要使用独立测试包的默认输出目录", OutDir.tree(ctx));
        String prefix = "vdacc-publish-" + UUID.randomUUID();
        String name = prefix + ".txt";
        Paths paths = new Paths(ctx);
        Fs fs = new Fs(ctx, paths);
        File staged = new File(paths.getStaging(), name + ".part");
        // try-with-resources 会把清理错误附到原始失败，保留真正的功能断言与堆栈。
        try (AutoCloseable cleanup = () -> {
            Files.deleteIfExists(staged.toPath());
            if (Build.VERSION.SDK_INT >= 29) {
                for (Uri uri : rows(ctx, prefix)) {
                    assertEquals(1, ctx.getContentResolver().delete(uri, null, null));
                }
            } else {
                Files.deleteIfExists(new File(paths.publicDir(), name).toPath());
            }
        }) {
            Files.write(staged.toPath(), new byte[]{41});
            JSONObject first = fs.publish(name);
            assertEquals(1, first.getLong("bytes"));
            assertTrue(staged.mkdir());
            try {
                fs.publish(name);
                fail("不可读的暂存目录应该导致复制失败");
            } catch (Exception expected) {
                assertTrue(expected instanceof BridgeException);
                assertEquals("EIO", ((BridgeException) expected).getCode());
            } finally {
                staged.delete();
            }
            if (Build.VERSION.SDK_INT < 29) {
                File old = new File(paths.publicDir(), name);
                assertEquals(41, Files.readAllBytes(old.toPath())[0]);
                Files.write(staged.toPath(), new byte[]{42});
                fs.publish(name);
                assertEquals(42, Files.readAllBytes(old.toPath())[0]);
            } else {
                assertEquals(1, rows(ctx, prefix).size());
                assertEquals(41, firstByte(ctx, first));
                Files.write(staged.toPath(), new byte[]{42});
                JSONObject second = fs.publish(name);
                assertFalse(first.getString("path").equals(second.getString("path")));
                assertEquals(41, firstByte(ctx, first));
                assertEquals(42, firstByte(ctx, second));
            }
        }
    }

    private int firstByte(Context ctx, JSONObject result) throws Exception {
        String uri = new Open(ctx).preview(result.getString("path")).getString("url");
        try (InputStream in = ctx.getContentResolver().openInputStream(Uri.parse(uri))) {
            assertNotNull(in);
            return in.read();
        }
    }

    private List<Uri> rows(Context ctx, String prefix) {
        Uri downloads = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
        List<Uri> found = new ArrayList<>();
        String filter = MediaStore.MediaColumns.RELATIVE_PATH + "=? AND "
                + MediaStore.MediaColumns.OWNER_PACKAGE_NAME + "=? AND "
                + MediaStore.MediaColumns.DISPLAY_NAME + " LIKE ?";
        Pattern ownFile = Pattern.compile(Pattern.quote(prefix) + "(?: \\(\\d+\\))?\\.txt");
        try (Cursor c = ctx.getContentResolver().query(downloads,
                new String[]{MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME},
                filter, new String[]{"Download/VDACC/", ctx.getPackageName(), prefix + "%"}, null)) {
            assertNotNull(c);
            while (c.moveToNext()) {
                if (ownFile.matcher(c.getString(1)).matches()) {
                    found.add(ContentUris.withAppendedId(downloads, c.getLong(0)));
                }
            }
        }
        return found;
    }
}
