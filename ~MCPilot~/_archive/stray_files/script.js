class PrimeGenerator {
    constructor() {
        this.primes = [];
        this.initializeElements();
        this.bindEvents();
    }

    initializeElements() {
        this.primeCountInput = document.getElementById('primeCount');
        this.maxNumberInput = document.getElementById('maxNumber');
        this.generateBtn = document.getElementById('generateBtn');
        this.clearBtn = document.getElementById('clearBtn');
        this.downloadBtn = document.getElementById('downloadBtn');
        this.showAnimationCheckbox = document.getElementById('showAnimation');
        this.showVisualizationCheckbox = document.getElementById('showVisualization');
        
        this.totalPrimesSpan = document.getElementById('totalPrimes');
        this.lastPrimeSpan = document.getElementById('lastPrime');
        this.primeSumSpan = document.getElementById('primeSum');
        this.primeAverageSpan = document.getElementById('primeAverage');
        
        this.primesContainer = document.getElementById('primesContainer');
        this.primeChart = document.getElementById('primeChart');
        this.loadingModal = document.getElementById('loadingModal');
    }

    bindEvents() {
        this.generateBtn.addEventListener('click', () => this.generatePrimes());
        this.clearBtn.addEventListener('click', () => this.clearResults());
        this.downloadBtn.addEventListener('click', () => this.downloadResults());
        
        this.primeCountInput.addEventListener('change', () => this.validateInput());
        this.maxNumberInput.addEventListener('change', () => this.validateInput());
    }

    validateInput() {
        const primeCount = parseInt(this.primeCountInput.value);
        const maxNumber = parseInt(this.maxNumberInput.value);
        
        if (primeCount < 1) this.primeCountInput.value = 1;
        if (primeCount > 1000) this.primeCountInput.value = 1000;
        if (maxNumber < 2) this.maxNumberInput.value = 2;
        if (maxNumber > 10000) this.maxNumberInput.value = 10000;
    }

    async generatePrimes() {
        this.showLoading();
        
        const primeCount = parseInt(this.primeCountInput.value);
        const maxNumber = parseInt(this.maxNumberInput.value);
        
        // Simulate async processing for better UX
        await new Promise(resolve => setTimeout(resolve, 100));
        
        this.primes = this.findPrimesUpTo(maxNumber);
        const selectedPrimes = this.primes.slice(0, primeCount);
        
        this.updateStats(selectedPrimes);
        this.displayPrimes(selectedPrimes);
        this.displayVisualization(selectedPrimes);
        
        this.hideLoading();
    }

    findPrimesUpTo(max) {
        const sieve = new Array(max + 1).fill(true);
        sieve[0] = sieve[1] = false;
        
        for (let i = 2; i * i <= max; i++) {
            if (sieve[i]) {
                for (let j = i * i; j <= max; j += i) {
                    sieve[j] = false;
                }
            }
        }
        
        return sieve.map((isPrime, num) => isPrime ? num : null).filter(num => num !== null);
    }

    updateStats(primes) {
        const total = primes.length;
        const lastPrime = primes[total - 1] || 0;
        const sum = primes.reduce((acc, prime) => acc + prime, 0);
        const average = total > 0 ? (sum / total).toFixed(2) : 0;
        
        this.totalPrimesSpan.textContent = total;
        this.lastPrimeSpan.textContent = lastPrime || '-';
        this.primeSumSpan.textContent = sum.toLocaleString();
        this.primeAverageSpan.textContent = average;
    }

    displayPrimes(primes) {
        this.primesContainer.innerHTML = '';
        
        primes.forEach((prime, index) => {
            const primeElement = document.createElement('div');
            primeElement.className = 'prime-number';
            primeElement.textContent = prime;
            primeElement.title = `Prime #${index + 1}: ${prime}`;
            
            if (this.showAnimationCheckbox.checked) {
                primeElement.style.animationDelay = `${index * 0.05}s`;
            }
            
            primeElement.addEventListener('click', () => this.showPrimeInfo(prime, index + 1));
            this.primesContainer.appendChild(primeElement);
        });
    }

    displayVisualization(primes) {
        if (!this.showVisualizationCheckbox.checked) {
            this.primeChart.innerHTML = '';
            return;
        }

        this.primeChart.innerHTML = '';
        const maxValue = Math.max(...primes);
        
        primes.forEach(prime => {
            const bar = document.createElement('div');
            bar.className = 'prime-bar';
            const height = (prime / maxValue) * 100;
            bar.style.height = `${height}%`;
            bar.title = `Prime: ${prime}`;
            
            bar.addEventListener('click', () => this.showPrimeInfo(prime, primes.indexOf(prime) + 1));
            this.primeChart.appendChild(bar);
        });
    }

    showPrimeInfo(prime, index) {
        const factors = this.getFactors(prime);
        const info = `Prime #${index}: ${prime}\nFactors: ${factors.join(', ')}`;
        
        // Create a temporary info element
        const infoElement = document.createElement('div');
        infoElement.style.cssText = `
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            background: white;
            padding: 1rem;
            border-radius: 0.5rem;
            box-shadow: 0 10px 25px rgba(0,0,0,0.1);
            z-index: 1001;
            border: 1px solid #e2e8f0;
            font-family: monospace;
            white-space: pre-line;
        `;
        infoElement.textContent = info;
        
        document.body.appendChild(infoElement);
        
        setTimeout(() => {
            document.body.removeChild(infoElement);
        }, 3000);
    }

    getFactors(number) {
        if (number === 1) return [1];
        if (this.isPrime(number)) return [1, number];
        
        const factors = [];
        for (let i = 1; i <= Math.sqrt(number); i++) {
            if (number % i === 0) {
                factors.push(i);
                if (i !== number / i) {
                    factors.push(number / i);
                }
            }
        }
        return factors.sort((a, b) => a - b);
    }

    isPrime(num) {
        if (num <= 1) return false;
        if (num <= 3) return true;
        if (num % 2 === 0 || num % 3 === 0) return false;
        
        for (let i = 5; i * i <= num; i += 6) {
            if (num % i === 0 || num % (i + 2) === 0) return false;
        }
        return true;
    }

    clearResults() {
        this.primes = [];
        this.primesContainer.innerHTML = '';
        this.primeChart.innerHTML = '';
        this.totalPrimesSpan.textContent = '0';
        this.lastPrimeSpan.textContent = '-';
        this.primeSumSpan.textContent = '0';
        this.primeAverageSpan.textContent = '0';
    }

    downloadResults() {
        if (this.primes.length === 0) {
            alert('No primes generated yet. Click "Generate Primes" first.');
            return;
        }
        
        const primeCount = parseInt(this.primeCountInput.value);
        const selectedPrimes = this.primes.slice(0, primeCount);
        
        let content = `Prime Numbers Report\n`;
        content += `Generated on: ${new Date().toLocaleString()}\n`;
        content += `Total primes: ${selectedPrimes.length}\n`;
        content += `Maximum number checked: ${Math.max(...selectedPrimes)}\n\n`;
        content += `Prime Numbers:\n`;
        content += `${selectedPrimes.map((prime, index) => `${index + 1}. ${prime}`).join('\n')}\n\n`;
        content += `Statistics:\n`;
        content += `Sum: ${selectedPrimes.reduce((acc, prime) => acc + prime, 0).toLocaleString()}\n`;
        content += `Average: ${(selectedPrimes.reduce((acc, prime) => acc + prime, 0) / selectedPrimes.length).toFixed(2)}\n`;
        content += `Largest prime: ${Math.max(...selectedPrimes)}\n`;
        
        const blob = new Blob([content], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `prime_numbers_${new Date().toISOString().split('T')[0]}.txt`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    showLoading() {
        this.loadingModal.classList.add('active');
    }

    hideLoading() {
        this.loadingModal.classList.remove('active');
    }
}

// Initialize the application when the DOM is loaded
document.addEventListener('DOMContentLoaded', () => {
    new PrimeGenerator();
});

// Add keyboard shortcuts
document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey) {
        switch(e.key) {
            case 'g':
                e.preventDefault();
                document.getElementById('generateBtn').click();
                break;
            case 'd':
                e.preventDefault();
                document.getElementById('downloadBtn').click();
                break;
            case 'l':
                e.preventDefault();
                document.getElementById('clearBtn').click();
                break;
        }
    }
});