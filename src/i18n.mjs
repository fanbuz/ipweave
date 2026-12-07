import { formatRegionSummary } from './ip-utils.mjs'

const zhRegionNames = new Intl.DisplayNames(['zh-CN'], { type: 'region' })
const enRegionNames = new Intl.DisplayNames(['en'], { type: 'region' })

const PROVINCE_EN_TO_ZH = {
  beijing: '北京市',
  tianjin: '天津市',
  shanghai: '上海市',
  chongqing: '重庆市',
  hebei: '河北省',
  shanxi: '山西省',
  liaoning: '辽宁省',
  jilin: '吉林省',
  heilongjiang: '黑龙江省',
  jiangsu: '江苏省',
  zhejiang: '浙江省',
  anhui: '安徽省',
  fujian: '福建省',
  jiangxi: '江西省',
  shandong: '山东省',
  henan: '河南省',
  hubei: '湖北省',
  hunan: '湖南省',
  guangdong: '广东省',
  hainan: '海南省',
  sichuan: '四川省',
  guizhou: '贵州省',
  yunnan: '云南省',
  shaanxi: '陕西省',
  gansu: '甘肃省',
  qinghai: '青海省',
  taiwan: '台湾省',
  'inner mongolia': '内蒙古自治区',
  guangxi: '广西壮族自治区',
  tibet: '西藏自治区',
  ningxia: '宁夏回族自治区',
  xinjiang: '新疆维吾尔自治区',
  'hong kong': '香港特别行政区',
  macao: '澳门特别行政区',
  macau: '澳门特别行政区',
  california: '加利福尼亚州',
  texas: '德克萨斯州',
  'new york': '纽约州',
  virginia: '弗吉尼亚州',
  florida: '佛罗里达州',
  washington: '华盛顿州',
  illinois: '伊利诺伊州',
  massachusetts: '马萨诸塞州',
  oregon: '俄勒冈州',
  tokyo: '东京都',
  osaka: '大阪府',
  'central singapore': '中区',
  england: '英格兰',
  ontario: '安大略省',
  queensland: '昆士兰州',
  'new south wales': '新南威尔士州',
  seoul: '首尔特别市',
}

const PROVINCE_ZH_TO_EN = {
  北京市: 'Beijing',
  天津市: 'Tianjin',
  上海市: 'Shanghai',
  重庆市: 'Chongqing',
  河北省: 'Hebei',
  山西省: 'Shanxi',
  辽宁省: 'Liaoning',
  吉林省: 'Jilin',
  黑龙江省: 'Heilongjiang',
  江苏省: 'Jiangsu',
  浙江省: 'Zhejiang',
  安徽省: 'Anhui',
  福建省: 'Fujian',
  江西省: 'Jiangxi',
  山东省: 'Shandong',
  河南省: 'Henan',
  湖北省: 'Hubei',
  湖南省: 'Hunan',
  广东省: 'Guangdong',
  海南省: 'Hainan',
  四川省: 'Sichuan',
  贵州省: 'Guizhou',
  云南省: 'Yunnan',
  陕西省: 'Shaanxi',
  gansu: 'Gansu',
  甘肃省: 'Gansu',
  青海省: 'Qinghai',
  台湾省: 'Taiwan',
  内蒙古自治区: 'Inner Mongolia',
  广西壮族自治区: 'Guangxi',
  西藏自治区: 'Tibet',
  宁夏回族自治区: 'Ningxia',
  新疆维吾尔自治区: 'Xinjiang',
  香港特别行政区: 'Hong Kong',
  澳门特别行政区: 'Macao',
}

const CITY_EN_TO_ZH = {
  beijing: '北京市',
  shanghai: '上海市',
  tianjin: '天津市',
  chongqing: '重庆市',
  hangzhou: '杭州市',
  shenzhen: '深圳市',
  guangzhou: '广州市',
  chengdu: '成都市',
  wuhan: '武汉市',
  nanjing: '南京市',
  "xi'an": '西安市',
  xian: '西安市',
  suzhou: '苏州市',
  xiamen: '厦门市',
  qingdao: '青岛市',
  taizhou: '台州市',
  'mountain view': '山景城',
  'san jose': '圣何塞',
  'san francisco': '旧金山',
  'los angeles': '洛杉矶',
  'santa clara': '圣克拉拉',
  seattle: '西雅图',
  'new york': '纽约',
  ashburn: '阿什本',
  chicago: '芝加哥',
  dallas: '达拉斯',
  boston: '波士顿',
  tokyo: '东京',
  osaka: '大阪',
  seoul: '首尔',
  singapore: '新加坡',
  'hong kong': '香港',
  'kwai chung': '葵涌',
  taipei: '台北',
  miami: '迈阿密',
  london: '伦敦',
  frankfurt: '法兰克福',
  amsterdam: '阿姆斯特丹',
  paris: '巴黎',
  berlin: '柏林',
  sydney: '悉尼',
  melbourne: '墨尔本',
  toronto: '多伦多',
  vancouver: '温哥华',
  dubai: '迪拜',
}

const CITY_ZH_TO_EN = {
  北京市: 'Beijing',
  上海市: 'Shanghai',
  天津市: 'Tianjin',
  重庆市: 'Chongqing',
  杭州市: 'Hangzhou',
  深圳市: 'Shenzhen',
  广州市: 'Guangzhou',
  成都市: 'Chengdu',
  武汉市: 'Wuhan',
  南京市: 'Nanjing',
  西安市: "Xi'an",
  苏州市: 'Suzhou',
  厦门市: 'Xiamen',
  长沙市: 'Changsha',
  郑州市: 'Zhengzhou',
  青岛市: 'Qingdao',
  台州市: 'Taizhou',
  东莞市: 'Dongguan',
  佛山市: 'Foshan',
  宁波市: 'Ningbo',
  香港: 'Hong Kong',
  澳门: 'Macao',
  台北市: 'Taipei',
  台北: 'Taipei',
  东京: 'Tokyo',
  新加坡: 'Singapore',
  首尔: 'Seoul',
  洛杉矶: 'Los Angeles',
  圣何塞: 'San Jose',
  山景城: 'Mountain View',
  纽约: 'New York',
  西雅图: 'Seattle',
  法兰克福: 'Frankfurt',
  伦敦: 'London',
}

const ISP_ZH_TO_EN = {
  电信: 'China Telecom',
  中国电信: 'China Telecom',
  移动: 'China Mobile',
  中国移动: 'China Mobile',
  联通: 'China Unicom',
  中国联通: 'China Unicom',
  广电: 'China Broadnet',
  中国广电: 'China Broadnet',
  铁通: 'China Tietong',
  教育网: 'CERNET',
  阿里: 'Alibaba Cloud',
  阿里云: 'Alibaba Cloud',
  腾讯: 'Tencent Cloud',
  腾讯云: 'Tencent Cloud',
  华为: 'Huawei Cloud',
  华为云: 'Huawei Cloud',
  百度: 'Baidu',
  百度云: 'Baidu Cloud',
}

const ISP_EN_TO_ZH = {
  'china telecom': '中国电信',
  chinanet: '中国电信',
  'china mobile': '中国移动',
  cmcc: '中国移动',
  'china unicom': '中国联通',
  alibaba: '阿里云',
  'alibaba cloud': '阿里云',
  tencent: '腾讯云',
  'tencent cloud': '腾讯云',
  'huawei cloud': '华为云',
}

export function normalizeLangOption(raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'zh' || s === 'zh-cn') return 'zh'
  if (s === 'en' || s === 'en-us') return 'en'
  if (s === 'auto') return 'auto'
  return ''
}

function safeRegionName(displayNames, code) {
  if (!code || !/^[A-Z]{2}$/.test(code)) return ''
  try {
    return displayNames.of(code) || ''
  } catch {
    return ''
  }
}

export function localizeGeoResult(result, lang = 'auto') {
  if (!result || lang === 'auto' || (lang !== 'zh' && lang !== 'en')) {
    return result
  }

  if (result.isPrivate) {
    if (lang === 'en') {
      return {
        ...result,
        country: 'Private Network',
        isp: 'LAN / Reserved',
        location: 'Private Network',
        summary: 'Private Network (LAN / Reserved)',
      }
    }
    return result
  }

  const code = String(result.countryCode || '').toUpperCase()
  let country = result.country
  let province = result.province
  let city = result.city
  let isp = result.isp

  if (lang === 'zh') {
    const localizedCountry = result.countryZh || safeRegionName(zhRegionNames, code)
    if (localizedCountry) {
      country = code === 'HK' || code === 'MO' ? localizedCountry.replace(/^中国/, '') : localizedCountry
    }
    if (result.provinceZh) {
      province = result.provinceZh
    } else if (province) {
      province = PROVINCE_EN_TO_ZH[province.toLowerCase()] || province
    }
    if (result.cityZh) {
      city = result.cityZh
    } else if (city) {
      city = CITY_EN_TO_ZH[city.toLowerCase()] || city
    }
    if (isp) {
      isp = ISP_EN_TO_ZH[isp.toLowerCase()] || isp
    }
  } else {
    const localizedCountry = result.countryEn || safeRegionName(enRegionNames, code)
    if (localizedCountry) {
      country = localizedCountry.replace(/\s+SAR China$/i, '')
    }
    if (result.provinceEn) {
      province = result.provinceEn
    } else if (province) {
      province = PROVINCE_ZH_TO_EN[province] || province
    }
    if (result.cityEn) {
      city = result.cityEn
    } else if (city) {
      city = CITY_ZH_TO_EN[city] || city
    }
    if (isp) {
      isp = ISP_ZH_TO_EN[isp] || isp
    }
  }

  const { location, summary } = formatRegionSummary({
    country,
    province,
    city,
    isp,
    unknownLabel: lang === 'en' ? 'Unknown Region' : '未知地区',
  })

  return {
    ...result,
    country,
    province,
    city,
    isp,
    location,
    summary,
  }
}
