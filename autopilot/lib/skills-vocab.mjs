// autopilot/lib/skills-vocab.mjs — a fixed vocabulary of named technologies
// for deterministic JD ↔ CV matching. Generic: no candidate data here.
//
// Each entry: [canonical name, RegExp]. Patterns use word boundaries and
// avoid the ambiguous one-letter / common-word names (C, R, Go, Swift, Ray)
// unless spelled unambiguously.

const W = s => new RegExp(`(?<![A-Za-z0-9])(?:${s})(?![A-Za-z0-9])`, 'i');

export const SKILLS = Object.freeze([
  // Languages
  ['Python', W('python')],
  ['Java', /(?<![A-Za-z0-9])java(?!\s*script)(?![A-Za-z0-9])/i],
  ['JavaScript', W('javascript|js(?=\\b)|ecmascript')],
  ['TypeScript', W('typescript')],
  ['Go', /(?<![A-Za-z0-9])(?:golang|Go(?=\s*(?:,|\/|\)|and\b|or\b|programming|language|lang\b)))/],
  ['Rust', W('rust')],
  ['C++', /(?<![A-Za-z0-9])c\+\+|(?<![A-Za-z0-9])cpp(?![A-Za-z0-9])/i],
  ['C#', /(?<![A-Za-z0-9])c#|\.net(?![A-Za-z0-9])/i],
  ['Kotlin', W('kotlin')],
  ['Scala', W('scala')],
  ['SQL', W('sql|postgres(?:ql)?|mysql|sqlite')],
  ['Bash', W('bash|shell scripting')],
  // ML / AI
  ['PyTorch', W('pytorch|torch')],
  ['TensorFlow', W('tensorflow')],
  ['JAX', W('jax')],
  ['scikit-learn', W('scikit-learn|sklearn')],
  ['Hugging Face', W('hugging ?face|transformers library')],
  ['LLMs', W('llms?|large language models?|foundation models?|gpt-?\\d|claude|gemini|llama')],
  ['RAG', W('rag|retrieval[- ]augmented(?: generation)?')],
  ['LangChain', W('langchain|langgraph')],
  ['LlamaIndex', W('llama ?index')],
  ['Vector databases', W('vector (?:db|database|store|search)s?|pinecone|weaviate|milvus|qdrant|pgvector|faiss|chroma(?:db)?')],
  ['Embeddings', W('embeddings?')],
  ['AI agents', W('(?:ai|llm|autonomous|coding) agents?|agentic|tool[- ]use|function calling|multi-agent|agent (?:frameworks?|workflows?|systems?|orchestration)|mcp')],
  ['Prompt engineering', W('prompt engineering|prompting')],
  ['Fine-tuning', W('fine[- ]?tun(?:e|ing|ed)|lora|qlora|peft|rlhf|sft')],
  ['LLM evaluation', W('evals?|(?:model|llm|offline|online) evaluations?|evaluation (?:frameworks?|harness(?:es)?|pipelines?|platforms?|suites?|infrastructure)|llm[- ]as[- ]a[- ]judge|benchmark(?:s|ing)?')],
  ['Inference optimization', W('inference optimi[sz]ation|quantization|quantized|distillation|pruning|kv[- ]cache|speculative decoding|model compression|latency optimi[sz]ation')],
  ['TensorRT', W('tensorrt|trt-llm|tensorrt-llm')],
  ['Triton', W('triton(?: inference server)?')],
  ['vLLM', W('vllm|tgi|text generation inference|sglang')],
  ['ONNX', W('onnx(?: ?runtime)?')],
  ['OpenVINO', W('openvino')],
  ['llama.cpp', W('llama\\.cpp|gguf|ggml')],
  ['CUDA', W('cuda|gpu kernels?|cutlass')],
  ['Computer vision', W('computer vision|object detection|image (?:classification|segmentation)|yolo(?:v\\d+)?|opencv|video analytics')],
  ['NLP', W('nlp|natural language processing')],
  ['Speech / audio', W('speech recognition|asr|text[- ]to[- ]speech|tts|audio models?|speech models?')],
  ['Multimodal', W('multi-?modal|vision[- ]language|vlms?')],
  ['Recommender systems', W('recommend(?:er|ation) systems?|ranking models?|personali[sz]ation')],
  ['MLOps', W('mlops|ml ops|model (?:serving|deployment|monitoring|registry)|mlflow|kubeflow|sagemaker|vertex ai|feature store')],
  ['Distributed training', W('distributed training|ddp|fsdp|deepspeed|megatron|model parallel(?:ism)?')],
  ['Spark', W('spark|pyspark|databricks')],
  ['Airflow', W('airflow|dagster|prefect')],
  ['Kafka', W('kafka|kinesis|pub/?sub')],
  // Backend / web
  ['FastAPI', W('fastapi')],
  ['Django', W('django')],
  ['Flask', W('flask')],
  ['Node.js', W('node\\.?js|express(?:\\.js)?')],
  ['Spring Boot', W('spring(?: boot| cloud| framework)?')],
  ['React', W('react(?:\\.js)?|next\\.js')],
  ['REST APIs', W('rest(?:ful)? apis?|rest services|http apis?')],
  ['gRPC', W('grpc|protobuf|protocol buffers')],
  ['GraphQL', W('graphql')],
  ['Microservices', W('microservices?|service[- ]oriented|distributed systems?')],
  ['Async / queues', W('celery|rabbitmq|sqs|message queues?|task queues?|async(?:hronous)? (?:processing|jobs|workers)')],
  ['Redis', W('redis|memcached')],
  ['PostgreSQL', W('postgres(?:ql)?')],
  ['MongoDB', W('mongo(?:db)?')],
  ['Elasticsearch', W('elasticsearch|opensearch')],
  ['Caching / rate limiting', W('rate limit(?:ing|er)?|circuit breakers?|caching')],
  ['Auth (JWT / OAuth)', W('jwt|oauth2?|openid connect|oidc')],
  // Infra / cloud
  ['AWS', W('aws|amazon web services|ec2|s3|lambda|ecs|eks')],
  ['GCP', W('gcp|google cloud(?: platform)?|bigquery|gke')],
  ['Azure', W('azure')],
  ['Docker', W('docker|containers?|containeri[sz]ation')],
  ['Kubernetes', W('kubernetes|k8s|helm')],
  ['Terraform', W('terraform|pulumi|infrastructure as code|iac')],
  ['CI/CD', W('ci/cd|ci ?cd|continuous (?:integration|delivery|deployment)|github actions|jenkins|gitlab ci')],
  ['Observability', W('observability|prometheus|grafana|opentelemetry|datadog|tracing|distributed tracing')],
  ['Linux', W('linux|unix')],
  ['Edge deployment', W('edge (?:devices?|deployment|computing|ai)|jetson|embedded (?:ml|devices?)|on-device')],
  ['Testing', W('unit tests?|integration tests?|pytest|junit|test automation|tdd')],
]);

/** Canonical skill names found in `text`, in vocabulary order. */
export function findSkills(text) {
  const t = String(text ?? '');
  return SKILLS.filter(([, re]) => re.test(t)).map(([name]) => name);
}

/** For one skill, the first line of `text` that mentions it (for evidence). */
export function lineMentioning(text, skill) {
  const entry = SKILLS.find(([n]) => n === skill);
  if (!entry) return null;
  for (const line of String(text ?? '').split('\n')) if (entry[1].test(line)) return line.trim().replace(/^[-*]\s+/, '').slice(0, 220);
  return null;
}
