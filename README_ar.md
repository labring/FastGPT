<div align="center">

<a href="https://fastgpt.io/?source=github&utm_source=github&utm_medium=referral&utm_campaign=github_home&utm_content=logo"><img src="/.github/imgs/logo.svg" width="120" height="120" alt="fastgpt logo"></a>

# FastGPT

<p align="center">
  <a href="./README_en.md">English</a> |
  <a href="./README.md">简体中文</a> |
  <a href="./README_id.md">Bahasa Indonesia</a> |
  <a href="./README_th.md">ไทย</a> |
  <a href="./README_vi.md">Tiếng Việt</a> |
  <a href="./README_ja.md">日本語</a> |
  <a href="./README_ar.md">العربية</a>
</p>

<div dir="rtl">

FastGPT منصة لبناء وكلاء الذكاء الاصطناعي (AI Agent)، توفّر إمكانات جاهزة لمعالجة البيانات واستدعاء النماذج. كما تتيح تنسيق سير العمل (workflow) عبر التصور المرئي (Flow)، لتحقيق سيناريوهات تطبيقات معقدة!

</div>

</div>

<p align="center">
  <a href="https://fastgpt.io/?source=github&utm_source=github&utm_medium=referral&utm_campaign=github_home&utm_content=cloud_badge">
    <img height="21" src="https://img.shields.io/badge/الاستخدام_عبر_الإنترنت-d4eaf7?style=flat-square&logo=spoj&logoColor=7d09f1" alt="cloud">
  </a>
  <a href="https://doc.fastgpt.io/guide/getting-started">
    <img height="21" src="https://img.shields.io/badge/التوثيق-7d09f1?style=flat-square" alt="document">
  </a>
  <a href="https://doc.fastgpt.io/self-host/dev">
    <img height="21" src="https://img.shields.io/badge/التطوير_المحلي-%23d4eaf7?style=flat-square&logo=xcode&logoColor=7d09f1" alt="development">
  </a>
  <a href="#-مشاريعنا-وروابطها">
    <img height="21" src="https://img.shields.io/badge/المشاريع_ذات_الصلة-7d09f1?style=flat-square" alt="project">
  </a>
</p>

<div dir="rtl">

https://github.com/labring/FastGPT/assets/15308462/7d3a38df-eb0e-4388-9250-2409bd33f6d4

## البدء السريع

يمكنك تشغيل FastGPT بسرعة باستخدام Docker. نفّذ الأمر التالي في الطرفية (terminal) واتبع التعليمات لسحب ملف الإعدادات.

<div dir="ltr">

```bash
# Run the command to pull the configuration file
bash <(curl -fsSL https://doc.fastgpt.io/deploy/install.sh)
# Start the service
docker compose up -d
```

</div>

بعد اكتمال التشغيل، يمكنك الوصول إلى FastGPT عبر `http://localhost:3000`. الحساب الافتراضي هو `root`، وكلمة المرور هي `1234`.

إذا واجهتك أي مشكلة، يمكنك [الاطلاع على دليل النشر الكامل عبر Docker](https://doc.fastgpt.io/self-host/deploy/docker)

## 🛸 الاستخدام

- **النسخة السحابية**  
  إذا كنت لا تحتاج إلى نشر خاص، يمكنك استخدام خدمتنا السحابية مباشرة عبر: [fastgpt.io](https://fastgpt.io/?source=github&utm_source=github&utm_medium=referral&utm_campaign=github_home&utm_content=cloud_service_link)

- **النسخة المجتمعية للاستضافة الذاتية**  
  يمكنك النشر بسرعة باستخدام [Docker](https://doc.fastgpt.io/self-host/deploy/docker)، أو استخدام [Sealos Cloud](https://doc.fastgpt.io/self-host/deploy/sealos) للنشر بنقرة واحدة.

- **النسخة التجارية**  
  إذا كنت تحتاج إلى ميزات أكمل أو دعم خدمي أعمق، يمكنك اختيار [النسخة التجارية](https://doc.fastgpt.io/guide/version/commercial). إلى جانب توفير البرنامج الكامل، نقدّم أيضًا إرشادات تطبيق لسيناريوهات محددة. يمكنك تقديم [طلب استشارة تجارية](https://fastgpt.io/contact?source=github&utm_source=github&utm_medium=referral&utm_campaign=github_home&utm_content=commercial_consultation).

## 💡 الميزات الأساسية

<div dir="ltr">

|                                    |                                    |
| ---------------------------------- | ---------------------------------- |
| ![Demo](./.github/imgs/intro1.png) | ![Demo](./.github/imgs/intro2.jpg) |
| ![Demo](./.github/imgs/intro3.png) | ![Demo](./.github/imgs/intro4.png) |

</div>

`1` تنسيق التطبيقات
   - [x] تنسيق مهارات الوكيل (Agent Skill)
   - [x] سير عمل الحوار وسير عمل الإضافات، ويشمل عقد أتمتة العمليات الروبوتية (Robotic Process Automation) الأساسية
   - [x] تفاعل المستخدم
   - [x] بروتوكول سياق النموذج (Model Context Protocol) ثنائي الاتجاه
   - [ ] توليد سير العمل بمساعدة الذكاء الاصطناعي

`2` تصحيح التطبيقات
   - [x] اختبار البحث في قاعدة المعرفة (knowledge base) على نقطة واحدة
   - [x] مراجع أثناء المحادثة مع إمكانات التعديل والحذف
   - [x] سجلات كاملة لسلسلة الاستدعاء
   - [x] تقييم التطبيقات
   - [ ] وضع تصحيح الأخطاء للتنسيق المتقدم
   - [ ] سجلات عقد التطبيق

`3` قاعدة المعرفة
   - [x] إعادة استخدام قواعد المعرفة المتعددة ودمجها
   - [x] تعديل المقاطع (chunk) وحذفها
   - [x] دعم الإدخال اليدوي والتقسيم المباشر واستيراد أزواج الأسئلة والأجوبة (QA)
   - [x] دعم ملفات `txt` و`md` و`html` و`pdf` و`docx` و`pptx` و`csv` و`xlsx` (ويمكن إضافة المزيد عبر طلب السحب (PR))، مع دعم قراءة الروابط والاستيراد الجماعي لملفات CSV
   - [x] الاسترجاع الهجين وإعادة الترتيب (rerank)
   - [x] قاعدة معرفة عبر API
   - [ ] 

`4` إمكانات الإضافات
   - [x] تحديثات فورية لأدوات النظام
   - [ ] تحديثات فورية لوحدة RAG
   - [ ] تحديثات فورية لحلقة الوكيل
   - [ ] إضافات مولّدة بالذكاء الاصطناعي في الوقت الفعلي

`5` ميزات التشغيل
   - [x] نافذة مشاركة بدون تسجيل دخول
   - [x] تضمين إطار (iframe) بنقرة واحدة
   - [x] مراجعة موحدة لسجلات الحوار مع وسم البيانات (data annotation)
   - [x] سجلات تشغيل التطبيقات

<a href="#readme">
    <img src="https://img.shields.io/badge/-العودة_إلى_الأعلى-7d09f1.svg" alt="#" align="right">
</a>

## 💪 مشاريعنا وروابطها

- [البدء السريع للتطوير المحلي](https://doc.fastgpt.io/self-host/dev)
- [توثيق OpenAPI](https://cloud.fastgpt.io/apidoc/systemopenapi)
- [FastGPT-plugin](https://github.com/labring/fastgpt-plugin)
- [AI Proxy: خدمة تجميع النماذج وموازنة الأحمال](https://github.com/labring/aiproxy)
- [Sealos: نشر تطبيقات العنقود بسرعة](https://github.com/labring/sealos)

<a href="#readme">
    <img src="https://img.shields.io/badge/-العودة_إلى_الأعلى-7d09f1.svg" alt="#" align="right">
</a>

## 🌿 النظام البيئي للأطراف الثالثة

- [AI Proxy: خدمة تجميع نماذج اللغة الكبيرة](https://sealos.run/aiproxy/?k=fastgpt-github/)
- [TokenDance - بوابة API متعددة المزودين للذكاء الاصطناعي](https://tokendance.space/)
- [SiliconCloud - منصة تجربة النماذج مفتوحة المصدر عبر الإنترنت](https://cloud.siliconflow.cn/i/TR9Ym0c4)

<a href="#readme">
    <img src="https://img.shields.io/badge/-العودة_إلى_الأعلى-7d09f1.svg" alt="#" align="right">
</a>

## 🏘️ المجتمع

انضم إلى مجموعتنا على Feishu:

![](https://oss.laf.run/otnvvf-imgs/fastgpt-feishu2.png)

<a href="#readme">
    <img src="https://img.shields.io/badge/-العودة_إلى_الأعلى-7d09f1.svg" alt="#" align="right">
</a>

## 🤝 المساهمون

نرحّب ترحيبًا كبيرًا بالمساهمات بمختلف أشكالها. إذا كنت مهتمًا بالمساهمة في الكود، فاطّلع على [المشكلات (Issues)](https://github.com/labring/FastGPT/issues?q=is%3Aissue+is%3Aopen+sort%3Aupdated-desc) المفتوحة في GitHub، وشاركنا أفكارك الرائعة!

<div dir="ltr">

<a href="https://github.com/labring/FastGPT/graphs/contributors" target="_blank">
  <img src="https://contrib.rocks/image?repo=labring/FastGPT" alt="Contributors" />
</a>

</div>

## 🌟 تاريخ النجوم (Star History)

<div dir="ltr">

<a href="https://github.com/labring/FastGPT/stargazers" target="_blank" style="display: block" align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://star-history.dera.page/svg?repos=labring/FastGPT&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://star-history.dera.page/svg?repos=labring/FastGPT&type=Date" />
    <img alt="Star History Chart" src="https://star-history.dera.page/svg?repos=labring/FastGPT&type=Date" />
  </picture>
</a>

</div>

<a href="#readme">
    <img src="https://img.shields.io/badge/-العودة_إلى_الأعلى-7d09f1.svg" alt="#" align="right">
</a>

## الترخيص (License)

يتبع هذا المستودع [ترخيص FastGPT مفتوح المصدر](./LICENSE).

1. يُسمح باستخدامه تجاريًا كخدمات خلفية (backend)، أما خدمات SaaS فغير مسموح بها.
2. يجب الاحتفاظ بمعلومات حقوق النشر ذات الصلة في أي خدمات تجارية لا تملك ترخيصًا تجاريًا.
3. يُرجى الاطلاع على [ترخيص FastGPT مفتوح المصدر](./LICENSE) للتفاصيل الكاملة.
4. للتواصل: <bdi>Dennis@sealos.io</bdi>، و[أسعار النسخة التجارية](https://doc.fastgpt.io/guide/version/commercial)

</div>
