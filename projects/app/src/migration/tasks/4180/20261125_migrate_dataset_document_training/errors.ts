import type { localeType } from '@fastgpt/global/common/i18n/type';
import { parseI18nString, parseLocale } from '@fastgpt/global/common/i18n/utils';

// 后台 Runner 按服务进程语言生成错误文本，现有迁移页直接展示。
const locale = parseLocale(Intl.DateTimeFormat().resolvedOptions().locale);

const messages = {
  snapshotWithoutCheckpoint: {
    en: 'Migration snapshot exists without its checkpoint',
    'zh-CN': '迁移快照存在，但缺少对应的断点。',
    'zh-Hant': '遷移快照存在，但缺少對應的中斷點。',
    'ko-KR': '마이그레이션 스냅샷에 해당하는 체크포인트가 없습니다.',
    'tr-TR': 'Taşıma anlık görüntüsü var ancak ilgili kontrol noktası eksik.'
  },
  queuePauseFailed: {
    en: 'Failed to pause the datasetTraining queue',
    'zh-CN': '无法暂停知识库训练队列。请检查 Redis 连接后重试。',
    'zh-Hant': '無法暫停知識庫訓練佇列。請檢查 Redis 連線後重試。',
    'ko-KR': '데이터셋 처리 큐를 일시 중지하지 못했습니다. Redis 연결을 확인하고 다시 시도하세요.',
    'tr-TR':
      'Veri kümesi işleme kuyruğu duraklatılamadı. Redis bağlantısını kontrol edip tekrar dene.'
  },
  discardActiveJobsFailed: {
    en: 'Failed to discard active dataset training jobs',
    'zh-CN': '无法丢弃在途训练任务。请检查队列和数据库连接后重试。',
    'zh-Hant': '無法捨棄執行中的訓練任務。請檢查佇列和資料庫連線後重試。',
    'ko-KR':
      '진행 중인 처리 작업을 폐기하지 못했습니다. 큐와 데이터베이스 연결을 확인하고 다시 시도하세요.',
    'tr-TR':
      'Devam eden görevler iptal edilemedi. Kuyruk ve veritabanı bağlantılarını kontrol edip tekrar dene.'
  },
  queueResumeFailed: {
    en: 'Failed to resume the datasetTraining queue',
    'zh-CN': '无法恢复知识库训练队列。请检查 Redis 连接后重试。',
    'zh-Hant': '無法恢復知識庫訓練佇列。請檢查 Redis 連線後重試。',
    'ko-KR': '데이터셋 처리 큐를 재개하지 못했습니다. Redis 연결을 확인하고 다시 시도하세요.',
    'tr-TR':
      'Veri kümesi işleme kuyruğu devam ettirilemedi. Redis bağlantısını kontrol edip tekrar dene.'
  },
  queueResumedEarly: {
    en: 'The datasetTraining queue was resumed before migration completed',
    'zh-CN': '知识库训练队列在迁移完成前已恢复。请在重试期间让系统管理队列。',
    'zh-Hant': '知識庫訓練佇列在遷移完成前已恢復。請在重試期間讓系統管理佇列。',
    'ko-KR':
      '마이그레이션이 끝나기 전에 데이터셋 처리 큐가 재개되었습니다. 재시도 중에는 시스템에서 큐를 관리하도록 두세요.',
    'tr-TR':
      'Veri kümesi işleme kuyruğu taşıma tamamlanmadan devam etti. Tekrar denerken kuyruğu sistemin yönetmesine izin ver.'
  },
  reconcileBusy: {
    en: 'Dataset training reconciliation is running. Retry after it finishes.',
    'zh-CN': '知识库训练对账仍在运行。请在对账结束后重试。',
    'zh-Hant': '知識庫訓練對帳仍在執行。請在對帳結束後重試。',
    'ko-KR': '데이터셋 처리 상태를 아직 확인하고 있습니다. 확인이 끝난 뒤 다시 시도하세요.',
    'tr-TR': 'Veri kümesi işleme durumlarının eşitlenmesi sürüyor. İşlem tamamlanınca tekrar dene.'
  },
  unresolvedRecords: {
    en: 'Dataset training migration still has unresolved records',
    'zh-CN': '知识库训练迁移仍有待修复记录。',
    'zh-Hant': '知識庫訓練遷移仍有待修復記錄。',
    'ko-KR': '데이터셋 처리 마이그레이션에서 수정해야 할 레코드가 남아 있습니다.',
    'tr-TR': 'Veri kümesi işleme taşımasında düzeltilmesi gereken kayıtlar var.'
  },
  tooManyFailedRecords: {
    en: 'Too many dataset training records need repair',
    'zh-CN': '需要修复的知识库训练记录过多。请处理已列出的记录后重试。',
    'zh-Hant': '需要修復的知識庫訓練記錄過多。請處理已列出的記錄後重試。',
    'ko-KR':
      '수정해야 할 데이터셋 처리 레코드가 너무 많습니다. 목록의 레코드를 수정한 뒤 다시 시도하세요.',
    'tr-TR':
      'Düzeltilmesi gereken çok fazla veri kümesi işleme kaydı var. Listelenen kayıtları düzeltip tekrar dene.'
  },
  unresolvedSourceRecords: {
    en: 'Dataset training migration has unresolved source records',
    'zh-CN': '知识库训练迁移中的源记录存在待修复问题。',
    'zh-Hant': '知識庫訓練遷移中的來源記錄有待修復的問題。',
    'ko-KR': '데이터셋 처리 마이그레이션의 원본 레코드 중 수정해야 할 항목이 있습니다.',
    'tr-TR': 'Veri kümesi işleme taşımasında bazı kaynak kayıtların düzeltilmesi gerekiyor.'
  },
  mongoUnavailable: {
    en: 'MongoDB connection is unavailable',
    'zh-CN': '无法连接 MongoDB。',
    'zh-Hant': '無法連線至 MongoDB。',
    'ko-KR': 'MongoDB에 연결할 수 없습니다.',
    'tr-TR': 'MongoDB bağlantısı kullanılamıyor.'
  },
  invalidSourceId: {
    en: 'Legacy training source ID is invalid',
    'zh-CN': '旧训练记录的 ID 无效。',
    'zh-Hant': '舊版訓練記錄的 ID 無效。',
    'ko-KR': '이전 처리 레코드의 ID가 유효하지 않습니다.',
    'tr-TR': 'Eski bir işleme kaydının kimliği geçersiz.'
  },
  invalidLegacyTaskId: {
    en: 'Invalid source ID in legacyTasks. Review legacy records with non-ObjectId _id values.',
    'zh-CN': '旧训练任务的 ID 无效。请检查 _id 不是 ObjectId 的记录。',
    'zh-Hant': '舊版訓練任務的 ID 無效。請檢查 _id 不是 ObjectId 的記錄。',
    'ko-KR': '이전 처리 작업의 ID가 유효하지 않습니다. _id가 ObjectId가 아닌 레코드를 확인하세요.',
    'tr-TR':
      'Eski bir işleme işinin kimliği geçersiz. _id değeri ObjectId olmayan kayıtları incele.'
  },
  invalidLegacyDataId: {
    en: 'Invalid source ID in remainingData. Review legacy records with non-ObjectId _id values.',
    'zh-CN': '旧分块的 ID 无效。请检查 _id 不是 ObjectId 的记录。',
    'zh-Hant': '舊分塊的 ID 無效。請檢查 _id 不是 ObjectId 的記錄。',
    'ko-KR':
      '이전 데이터 청크의 ID가 유효하지 않습니다. _id가 ObjectId가 아닌 레코드를 확인하세요.',
    'tr-TR':
      'Eski bir veri parçasının kimliği geçersiz. _id değeri ObjectId olmayan kayıtları incele.'
  },
  balanceMissing: {
    en: 'Migration team balance has not been recorded',
    'zh-CN': '缺少迁移时的团队余额记录。',
    'zh-Hant': '缺少遷移時的團隊餘額記錄。',
    'ko-KR': '이 마이그레이션의 팀 잔액이 기록되지 않았습니다.',
    'tr-TR': 'Bu taşıma için ekip bakiyesi kaydedilmemiş.'
  },
  usageIdConflict: {
    en: 'Migration usage ID is already in use',
    'zh-CN': '迁移使用的用量账单 ID 已被占用。',
    'zh-Hant': '遷移使用的用量帳單 ID 已被占用。',
    'ko-KR': '이 마이그레이션에 사용할 사용량 ID가 이미 사용 중입니다.',
    'tr-TR': 'Bu taşımanın kullanım kimliği zaten kullanılıyor.'
  },
  billingOwnerOrNameMissing: {
    en: 'Document is missing its billing owner or name',
    'zh-CN': '文档缺少计费归属或名称。',
    'zh-Hant': '文件缺少計費歸屬或名稱。',
    'ko-KR': '문서의 청구 담당자 또는 이름이 누락되었습니다.',
    'tr-TR': 'Belgenin faturalandırma sahibi veya adı eksik.'
  },
  billInvalid: {
    en: 'Migration training bill is missing or mismatched',
    'zh-CN': '迁移生成的训练账单缺失或不匹配。',
    'zh-Hant': '遷移產生的訓練帳單缺失或不相符。',
    'ko-KR': '마이그레이션에서 생성한 처리 청구서가 없거나 일치하지 않습니다.',
    'tr-TR': 'Taşımanın işleme faturası eksik veya eşleşmiyor.'
  },
  billItemsInvalid: {
    en: 'Migration training bill items are missing or mismatched',
    'zh-CN': '迁移生成的训练账单明细缺失或不匹配。',
    'zh-Hant': '遷移產生的訓練帳單明細缺失或不相符。',
    'ko-KR': '마이그레이션에서 생성한 처리 청구서의 항목이 없거나 일치하지 않습니다.',
    'tr-TR': 'Taşımanın işleme faturasında eksik veya eşleşmeyen kalemler var.'
  },
  embeddingModelMissing: {
    en: 'Knowledge base is missing its embedding model reference',
    'zh-CN': '知识库缺少索引模型引用。',
    'zh-Hant': '知識庫缺少索引模型參照。',
    'ko-KR': '데이터셋에 임베딩 모델 참조가 없습니다.',
    'tr-TR': 'Veri kümesinde Embedding modeli referansı eksik.'
  },
  frozenSourceDisappeared: {
    en: 'Frozen migration source disappeared',
    'zh-CN': '源记录已从迁移快照中消失。',
    'zh-Hant': '來源記錄已從遷移快照中消失。',
    'ko-KR': '원본 레코드가 마이그레이션 스냅샷에서 사라졌습니다.',
    'tr-TR': 'Bir kaynak kayıt taşıma anlık görüntüsünden kayboldu.'
  },
  receiptChanged: {
    en: 'Frozen migration result changed before commit',
    'zh-CN': '快照中的迁移结果在提交前发生变化。',
    'zh-Hant': '快照中的遷移結果在提交前發生變更。',
    'ko-KR': '커밋 전에 스냅샷의 마이그레이션 결과가 변경되었습니다.',
    'tr-TR': 'Anlık görüntüdeki taşıma sonucu kaydedilmeden önce değişti.'
  },
  receiptMissing: {
    en: 'Frozen source has no completed migration result',
    'zh-CN': '快照中的源记录缺少已完成的迁移结果。',
    'zh-Hant': '快照中的來源記錄缺少已完成的遷移結果。',
    'ko-KR': '스냅샷의 원본 레코드에 완료된 마이그레이션 결과가 없습니다.',
    'tr-TR': 'Anlık görüntüdeki kaynak kaydın tamamlanmış bir taşıma sonucu yok.'
  },
  deletedParentRestored: {
    en: 'Deleted source parent is now present',
    'zh-CN': '此前已删除的上级记录现在又存在。',
    'zh-Hant': '先前已刪除的上層記錄現在又存在。',
    'ko-KR': '삭제된 것으로 확인한 상위 레코드가 다시 존재합니다.',
    'tr-TR': 'Silinmiş olarak işaretlenen üst kayıt artık mevcut.'
  },
  completedDataIndexesMissing: {
    en: 'Completed data is missing its formal index references',
    'zh-CN': '已完成索引的分块缺少正式索引引用。',
    'zh-Hant': '已完成索引的分塊缺少正式索引參照。',
    'ko-KR': '이전에 인덱싱된 청크의 인덱스 참조가 누락되었습니다.',
    'tr-TR': 'Önceden dizinlenen bir veri parçasının dizin referansları eksik.'
  },
  legacyTaskResultMissing: {
    en: 'Data has no matching legacy task result',
    'zh-CN': '分块找不到对应的旧任务迁移结果。',
    'zh-Hant': '分塊找不到對應的舊版任務遷移結果。',
    'ko-KR': '청크에 대응하는 이전 작업 결과가 없습니다.',
    'tr-TR': 'Veri parçasıyla eşleşen eski iş sonucu yok.'
  },
  rebuildResultMissing: {
    en: 'Legacy rebuild task has no migrated data result',
    'zh-CN': '旧重建任务缺少对应的分块迁移结果。',
    'zh-Hant': '舊版重建任務缺少對應的分塊遷移結果。',
    'ko-KR': '이전 재인덱싱 작업에 마이그레이션된 청크 결과가 없습니다.',
    'tr-TR': 'Eski yeniden dizinleme işinin taşınmış veri parçası sonucu yok.'
  },
  roundValidationMissing: {
    en: 'Migrated target is missing its round validation record',
    'zh-CN': '迁移后的目标记录缺少训练轮次校验记录。',
    'zh-Hant': '遷移後的目標記錄缺少訓練輪次驗證記錄。',
    'ko-KR': '마이그레이션된 레코드에 처리 회차 검증 기록이 없습니다.',
    'tr-TR': 'Taşınan kaydın işleme turu doğrulama kaydı eksik.'
  },
  migratedRoundMissing: {
    en: 'Migrated document training round is missing',
    'zh-CN': '迁移后的文档训练轮次缺失。',
    'zh-Hant': '遷移後的文件訓練輪次缺失。',
    'ko-KR': '마이그레이션된 문서에 처리 회차가 없습니다.',
    'tr-TR': 'Taşınan belgenin işleme turu eksik.'
  },
  targetChanged: {
    en: 'Migrated target is missing or differs from the committed result',
    'zh-CN': '迁移后的目标记录缺失，或与已提交的结果不一致。',
    'zh-Hant': '遷移後的目標記錄缺失，或與已提交的結果不一致。',
    'ko-KR': '마이그레이션된 레코드가 없거나 커밋된 결과와 다릅니다.',
    'tr-TR': 'Taşınan kayıt eksik veya kaydedilen sonuçtan farklı.'
  },
  roundMissing: {
    en: 'Migration training round is missing',
    'zh-CN': '缺少本次迁移创建的训练轮次。',
    'zh-Hant': '缺少本次遷移建立的訓練輪次。',
    'ko-KR': '이 마이그레이션에서 생성한 처리 회차가 없습니다.',
    'tr-TR': 'Bu taşımanın oluşturduğu işleme turu eksik.'
  },
  documentScopeMismatch: {
    en: 'Document belongs to a different team or knowledge base',
    'zh-CN': '文档属于其他团队或知识库。',
    'zh-Hant': '文件屬於其他團隊或知識庫。',
    'ko-KR': '문서가 다른 팀 또는 데이터셋에 속합니다.',
    'tr-TR': 'Belge farklı bir ekibe veya veri kümesine ait.'
  },
  datasetTeamMismatch: {
    en: 'Knowledge base belongs to a different team',
    'zh-CN': '知识库属于其他团队。',
    'zh-Hant': '知識庫屬於其他團隊。',
    'ko-KR': '데이터셋이 다른 팀에 속합니다.',
    'tr-TR': 'Veri kümesi farklı bir ekibe ait.'
  },
  folderCannotTrain: {
    en: 'A folder cannot own training work',
    'zh-CN': '文件夹无法关联训练任务。',
    'zh-Hant': '資料夾無法關聯訓練任務。',
    'ko-KR': '폴더에는 처리 작업을 연결할 수 없습니다.',
    'tr-TR': 'Bir klasöre işleme işi bağlanamaz.'
  },
  documentRoundConflict: {
    en: 'Document already has a different or running training round',
    'zh-CN': '文档已有其他训练轮次，或训练轮次仍在运行。',
    'zh-Hant': '文件已有其他訓練輪次，或訓練輪次仍在執行。',
    'ko-KR': '문서에 다른 처리 회차가 있거나 진행 중인 회차가 있습니다.',
    'tr-TR': 'Belgenin farklı bir işleme turu var veya bir tur devam ediyor.'
  },
  dataScopeMismatch: {
    en: 'Referenced data belongs to a different document',
    'zh-CN': '引用的分块属于其他文档。',
    'zh-Hant': '參照的分塊屬於其他文件。',
    'ko-KR': '참조한 청크가 다른 문서에 속합니다.',
    'tr-TR': 'Başvurulan veri parçası farklı bir belgeye ait.'
  },
  qaTextEmpty: {
    en: 'QA source text is empty',
    'zh-CN': 'QA 源文本为空。',
    'zh-Hant': 'QA 來源文字為空。',
    'ko-KR': 'QA 원본 텍스트가 비어 있습니다.',
    'tr-TR': 'QA kaynak metni boş.'
  },
  indexDataIdMissing: {
    en: 'Legacy index task is missing its data ID',
    'zh-CN': '旧索引任务缺少分块 ID。',
    'zh-Hant': '舊版索引任務缺少分塊 ID。',
    'ko-KR': '이전 인덱싱 작업에 청크 ID가 없습니다.',
    'tr-TR': 'Eski dizinleme işinin veri parçası kimliği eksik.'
  },
  indexDataMissing: {
    en: 'Legacy index task references missing data',
    'zh-CN': '旧索引任务引用的分块不存在。',
    'zh-Hant': '舊版索引任務參照的分塊不存在。',
    'ko-KR': '이전 인덱싱 작업이 존재하지 않는 청크를 참조합니다.',
    'tr-TR': 'Eski dizinleme işi artık mevcut olmayan bir veri parçasına başvuruyor.'
  },
  duplicateDataTask: {
    en: 'Multiple legacy tasks target the same data',
    'zh-CN': '多个旧任务指向同一个分块。',
    'zh-Hant': '多個舊版任務指向同一個分塊。',
    'ko-KR': '여러 이전 작업이 같은 청크를 대상으로 합니다.',
    'tr-TR': 'Birden fazla eski iş aynı veri parçasını hedefliyor.'
  },
  rebuildTargetNeverIndexed: {
    en: 'Rebuild task references data that has never been indexed',
    'zh-CN': '重建任务引用的分块从未建立过索引。',
    'zh-Hant': '重建任務參照的分塊從未建立過索引。',
    'ko-KR': '재인덱싱 작업이 한 번도 인덱싱되지 않은 청크를 참조합니다.',
    'tr-TR': 'Yeniden dizinleme işi hiç dizinlenmemiş bir veri parçasına başvuruyor.'
  },
  firstIndexTargetMissing: {
    en: 'Legacy first-index target is absent from the frozen snapshot',
    'zh-CN': '迁移快照缺少待首次建立索引的旧分块。',
    'zh-Hant': '遷移快照缺少待首次建立索引的舊分塊。',
    'ko-KR': '마이그레이션 스냅샷에 최초 인덱싱을 기다리는 이전 청크가 없습니다.',
    'tr-TR': 'Taşıma anlık görüntüsünde ilk kez dizinlenmeyi bekleyen eski veri parçası eksik.'
  },
  indexStateUnknown: {
    en: 'Cannot determine legacy index state',
    'zh-CN': '无法确定旧分块的索引状态。',
    'zh-Hant': '無法判斷舊分塊的索引狀態。',
    'ko-KR': '이전 청크의 인덱싱 상태를 확인할 수 없습니다.',
    'tr-TR': 'Eski veri parçasının dizinleme durumu belirlenemedi.'
  },
  frozenDataMissing: {
    en: 'Frozen data no longer exists',
    'zh-CN': '快照所引用的原分块已不存在。',
    'zh-Hant': '快照參照的原始分塊已不存在。',
    'ko-KR': '스냅샷이 참조하는 원본 청크가 더 이상 존재하지 않습니다.',
    'tr-TR': 'Anlık görüntünün başvurduğu orijinal veri parçası artık mevcut değil.'
  },
  rebuildIndexesMissing: {
    en: 'Rebuild data has no formal index references',
    'zh-CN': '待重建的分块缺少正式索引引用。',
    'zh-Hant': '待重建的分塊缺少正式索引參照。',
    'ko-KR': '재인덱싱을 기다리는 청크의 인덱스 참조가 누락되었습니다.',
    'tr-TR': 'Yeniden dizinlenmeyi bekleyen veri parçasının dizin referansları eksik.'
  },
  unrecognizedDataStatus: {
    en: 'Unrecognized legacy data status',
    'zh-CN': '无法识别旧分块的训练状态。',
    'zh-Hant': '無法辨識舊分塊的訓練狀態。',
    'ko-KR': '이전 청크의 처리 상태를 인식할 수 없습니다.',
    'tr-TR': 'Eski veri parçasının işleme durumu tanınmıyor.'
  },
  legacyDataInputMissing: {
    en: 'Legacy data has no usable text or image',
    'zh-CN': '旧分块缺少可用的文本或图片。',
    'zh-Hant': '舊分塊缺少可用的文字或圖片。',
    'ko-KR': '이전 청크에 사용할 수 있는 텍스트 또는 이미지가 없습니다.',
    'tr-TR': 'Eski veri parçasında kullanılabilir metin veya görsel yok.'
  },
  legacyTaskInputMissing: {
    en: 'Legacy index task has no usable text or image',
    'zh-CN': '旧索引任务缺少可用的文本或图片。',
    'zh-Hant': '舊版索引任務缺少可用的文字或圖片。',
    'ko-KR': '이전 인덱싱 작업에 사용할 수 있는 텍스트 또는 이미지가 없습니다.',
    'tr-TR': 'Eski dizinleme işinde kullanılabilir metin veya görsel yok.'
  },
  legacyImageScopeMismatch: {
    en: 'Legacy image belongs to a different knowledge base',
    'zh-CN': '旧图片属于其他知识库。',
    'zh-Hant': '舊圖片屬於其他知識庫。',
    'ko-KR': '이전 이미지가 다른 데이터셋에 속합니다.',
    'tr-TR': 'Eski görsel farklı bir veri kümesine ait.'
  },
  privateStorageRequired: {
    en: 'Private storage is required to retain the migrated image',
    'zh-CN': '保留迁移后的图片需要启用私有存储。',
    'zh-Hant': '保留遷移後的圖片需要啟用私有儲存空間。',
    'ko-KR': '마이그레이션된 이미지를 보관하려면 비공개 스토리지를 활성화하세요.',
    'tr-TR': 'Taşınan görseli saklamak için özel depolamayı etkinleştir.'
  },
  rebuildErrorMissing: {
    en: 'Failed legacy rebuild has no error',
    'zh-CN': '失败的旧重建任务缺少错误信息。',
    'zh-Hant': '失敗的舊版重建任務缺少錯誤資訊。',
    'ko-KR': '실패한 이전 재인덱싱 작업에 오류 정보가 없습니다.',
    'tr-TR': 'Başarısız olan eski yeniden dizinleme işinin hata ayrıntıları eksik.'
  },
  dataStatusChanged: {
    en: 'Data status changed since the migration source was frozen',
    'zh-CN': '分块状态在迁移快照建立后发生变化。',
    'zh-Hant': '分塊狀態在遷移快照建立後發生變更。',
    'ko-KR': '마이그레이션 스냅샷을 만든 뒤 청크 상태가 변경되었습니다.',
    'tr-TR': 'Taşıma anlık görüntüsü alındıktan sonra veri parçasının durumu değişti.'
  },
  targetIdConflict: {
    en: 'Migration target ID is already in use',
    'zh-CN': '迁移目标 ID 已被占用。',
    'zh-Hant': '遷移目標 ID 已被占用。',
    'ko-KR': '마이그레이션 대상 ID가 이미 사용 중입니다.',
    'tr-TR': 'Taşıma hedefi kimliği zaten kullanılıyor.'
  },
  roundChangedBeforeCreation: {
    en: 'Training round changed before creation',
    'zh-CN': '创建训练轮次前，文档的训练状态发生变化。',
    'zh-Hant': '建立訓練輪次前，文件的訓練狀態發生變更。',
    'ko-KR': '처리 회차를 생성하기 전에 문서의 처리 상태가 변경되었습니다.',
    'tr-TR': 'İşleme turu oluşturulmadan önce belgenin işleme durumu değişti.'
  },
  roundChangedBeforePausing: {
    en: 'Training round changed before pausing',
    'zh-CN': '训练轮次在暂停前发生变化。',
    'zh-Hant': '訓練輪次在暫停前發生變更。',
    'ko-KR': '일시 중지 전에 처리 회차가 변경되었습니다.',
    'tr-TR': 'İşleme turu duraklatılmadan önce değişti.'
  },
  roundChangedBeforeParse: {
    en: 'Training round changed before writing the parse task',
    'zh-CN': '训练轮次在写入解析任务前发生变化。',
    'zh-Hant': '訓練輪次在寫入解析任務前發生變更。',
    'ko-KR': '파싱 작업을 저장하기 전에 처리 회차가 변경되었습니다.',
    'tr-TR': 'Ayrıştırma işi kaydedilmeden önce işleme turu değişti.'
  },
  dataChangedBeforeCommit: {
    en: 'Migration data changed before commit',
    'zh-CN': '分块数据在提交迁移结果前发生变化。',
    'zh-Hant': '分塊資料在提交遷移結果前發生變更。',
    'ko-KR': '마이그레이션 결과를 커밋하기 전에 청크가 변경되었습니다.',
    'tr-TR': 'Taşıma sonucu kaydedilmeden önce veri parçası değişti.'
  },
  roundChangedDuringBalanceRefresh: {
    en: 'Migration round changed during balance refresh',
    'zh-CN': '训练轮次在刷新团队余额时发生变化。',
    'zh-Hant': '訓練輪次在重新整理團隊餘額時發生變更。',
    'ko-KR': '팀 잔액을 갱신하는 중에 처리 회차가 변경되었습니다.',
    'tr-TR': 'Ekip bakiyesi yenilenirken işleme turu değişti.'
  },
  stoppedJobErrorMissing: {
    en: 'Stopped legacy training is missing its error',
    'zh-CN': '已停止的旧训练任务缺少错误信息。',
    'zh-Hant': '已停止的舊版訓練任務缺少錯誤資訊。',
    'ko-KR': '중지된 이전 처리 작업에 오류 정보가 없습니다.',
    'tr-TR': 'Durdurulan eski işleme işinin hata ayrıntıları eksik.'
  },
  frozenSourceMissing: {
    en: 'Frozen source {{detail}} is missing during retry',
    'zh-CN': '重试时，迁移快照缺少源记录 {{detail}}。',
    'zh-Hant': '重試時，遷移快照缺少來源記錄 {{detail}}。',
    'ko-KR': '재시도 중 마이그레이션 스냅샷에서 원본 레코드 {{detail}}을 찾을 수 없습니다.',
    'tr-TR': 'Tekrar deneme sırasında taşıma anlık görüntüsünde {{detail}} kaynak kaydı bulunamadı.'
  },
  frozenCountChanged: {
    en: 'Frozen source count changed in {{detail}}',
    'zh-CN': '迁移快照中 {{detail}} 的记录数量已变化。',
    'zh-Hant': '遷移快照中 {{detail}} 的記錄數量已變更。',
    'ko-KR': '{{detail}} 스냅샷의 원본 레코드 수가 변경되었습니다.',
    'tr-TR': '{{detail}} anlık görüntüsündeki kaynak kayıt sayısı değişti.'
  },
  incompleteSnapshot: {
    en: 'Incomplete {{detail}} snapshot. Restore the missing records from the cutover backup before retrying.',
    'zh-CN': '{{detail}} 快照不完整。请从切换前的备份补回缺失记录，再重试。',
    'zh-Hant': '{{detail}} 快照不完整。請從切換前的備份補回缺少的記錄，再重試。',
    'ko-KR':
      '{{detail}} 스냅샷이 불완전합니다. 업그레이드 전 백업에서 누락된 레코드를 복원한 뒤 다시 시도하세요.',
    'tr-TR':
      '{{detail}} anlık görüntüsü eksik. Yükseltme öncesi yedekten eksik kayıtları geri yükleyip tekrar dene.'
  },
  invalidRecordField: {
    en: 'Invalid record field: {{detail}}',
    'zh-CN': '记录字段 {{detail}} 的值无效。',
    'zh-Hant': '記錄欄位 {{detail}} 的值無效。',
    'ko-KR': '레코드의 {{detail}} 필드 값이 유효하지 않습니다.',
    'tr-TR': 'Kayıttaki {{detail}} alanının değeri geçersiz.'
  },
  legacyIndexTaskMissing: {
    en: 'Legacy index task is missing. Retry using the saved data.',
    'zh-CN': '旧索引任务已缺失。请用已保存的分块数据重试。',
    'zh-Hant': '舊版索引任務已缺失。請使用已儲存的分塊資料重試。',
    'ko-KR': '이전 인덱싱 작업이 누락되었습니다. 저장된 청크 데이터로 다시 시도하세요.',
    'tr-TR': 'Eski dizinleme görevi eksik. Kaydedilen veri parçasıyla tekrar dene.'
  },
  jobDiscardedForMigration: {
    en: 'Dataset training job discarded for migration',
    'zh-CN': '知识库训练任务已因迁移取消。',
    'zh-Hant': '知識庫訓練任務已因遷移取消。',
    'ko-KR': '마이그레이션으로 인해 데이터셋 처리 작업이 취소되었습니다.',
    'tr-TR': 'Veri kümesi işleme görevi taşıma için iptal edildi.'
  }
} satisfies Record<string, Record<localeType, string>>;

/** 翻译任务定义的错误，标识、阶段名和字段名保留原值。 */
export const trainingMigrationError = (key: keyof typeof messages, detail?: string): string => {
  const message = parseI18nString(messages[key], locale);
  return detail === undefined ? message : message.replace('{{detail}}', () => detail);
};
