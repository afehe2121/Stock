رفع التطبيق على GitHub وعمل رابط https + ملف APK (مرة واحدة)

1) ادخل github.com بحسابك (afehe2121) > New repository. الاسم: warehouse-count. اختار Public (لازم Public عشان GitHub Pages المجاني). مفيش فيه أي سر: مفتاح Supabase العام بس، وبياناتك محمية في Supabase نفسه.
2) في صفحة الـ repo اضغط "uploading an existing file"، وافتح الزيب (warehouse-count-github.zip) بعد فكه، واسحب كل الملفات والمجلدات (ومنها مجلد .github المخفي) واضغط Commit changes.
   لو مجلد .github ما ظهرش من السحب: اضغط Add file > Create new file، اكتب .github/workflows/apk.yml والصق محتوى الملف، وكرر مع pages.yml.
3) Settings > Pages > Source: اختار "GitHub Actions". ثم تاب Actions وشغّل "Publish web app" (Run workflow). بعد دقيقة هيطلع رابط التطبيق: https://afehe2121.github.io/warehouse-count/ (ابعتهولي).
4) في Supabase: Authentication > URL Configuration: حط الرابط ده في Site URL وكمان في Redirect URLs. كده استرجاع كلمة السر والكاميرا يشتغلوا.
5) الـ APK: تاب Actions > "Build Android APK" > Run workflow. بعد حوالي 5 دقايق افتح التشغيلة وانزل من تحت Artifacts ملف warehouse-count-apk (زيب جواه app-debug.apk). انقله للموبايل وثبّته (لازم تسمح بالتثبيت من مصدر غير معروف).
